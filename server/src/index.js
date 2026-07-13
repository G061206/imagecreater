import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import compression from "compression";
import express from "express";
import helmet from "helmet";
import pino from "pino";
import pinoHttp from "pino-http";
import { z } from "zod";
import { config } from "./config.js";
import { generateForUser, generationSchema } from "./generation.js";
import { FixedWindowRateLimiter, HttpError } from "./limits.js";
import { LOGGER_OPTIONS } from "./logging.js";
import { authenticate, supabaseAdmin } from "./supabase.js";

const logger = pino({
  ...LOGGER_OPTIONS,
  level: process.env.LOG_LEVEL || "info",
});
const app = express();
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const dist = path.join(root, "app", "dist");

app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(pinoHttp({ logger }));
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      connectSrc: ["'self'", "https:"],
      imgSrc: ["'self'", "data:", "blob:", "https:"],
      fontSrc: ["'self'", "data:"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"],
    },
  },
  crossOriginResourcePolicy: { policy: "cross-origin" },
}));
app.use(compression());
const requestBodyLimitMb = Math.ceil((config.MAX_REFERENCE_IMAGE_BYTES * 4 * 4 / 3) / (1024 * 1024)) + 2;
app.use(express.json({ limit: `${requestBodyLimitMb}mb` }));

const generationRateLimiter = new FixedWindowRateLimiter({ windowMs: 60_000 });

function limitGenerationRequests(request, response, next) {
  const result = generationRateLimiter.consumeMany([
    { key: `user:${request.user.id}`, limit: config.GENERATION_RATE_LIMIT_PER_MINUTE },
    { key: `ip:${request.ip}`, limit: config.GENERATION_RATE_LIMIT_PER_MINUTE * 4 },
  ]);
  if (result.allowed) return next();
  response.set("Retry-After", String(Math.ceil(result.retryAfterMs / 1000)));
  return next(new HttpError("Too many generation requests", {
    status: 429,
    code: "GENERATION_RATE_LIMIT",
  }));
}

let openRouterHealthCache = { checkedAt: 0, ok: false };

async function checkOpenRouter({ force = false } = {}) {
  if (!force && Date.now() - openRouterHealthCache.checkedAt < 30_000) return openRouterHealthCache;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.OPENROUTER_HEALTH_TIMEOUT_MS);
  try {
    const response = await fetch(`${config.OPENROUTER_BASE_URL.replace(/\/$/, "")}/models`, {
      signal: controller.signal,
      headers: { Authorization: `Bearer ${config.OPENROUTER_API_KEY}` },
    });
    openRouterHealthCache = { checkedAt: Date.now(), ok: response.ok, status: response.status };
    await response.body?.cancel();
  } catch {
    openRouterHealthCache = { checkedAt: Date.now(), ok: false, status: 0 };
  } finally {
    clearTimeout(timeout);
  }
  return openRouterHealthCache;
}

app.get("/api/health", async (_request, response) => {
  const [{ error }, provider] = await Promise.all([
    supabaseAdmin.from("ai_models").select("id", { head: true, count: "exact" }),
    checkOpenRouter({ force: true }),
  ]);
  const ok = !error && provider.ok;
  response.status(ok ? 200 : 503).json({
    status: ok ? "ok" : "degraded",
    database: error ? "unavailable" : "ok",
    openrouter: provider.ok ? "ok" : "unavailable",
  });
});

app.get("/api/live", (_request, response) => {
  response.json({ status: "ok" });
});

app.get("/api/models", authenticate, async (_request, response, next) => {
  try {
    const { data, error } = await supabaseAdmin.from("ai_models").select("id,name,provider,badge,enabled,ratios,sizes,qualities,credit_cost").eq("enabled", true).order("credit_cost");
    if (error) throw error;
    response.json({ models: data });
  } catch (error) { next(error); }
});

const adminUpdateSchema = z.object({
  role: z.enum(["user", "admin"]).optional(),
  plan: z.enum(["free", "pro", "studio"]).optional(),
  credits: z.number().int().min(0).max(100000000).optional(),
  status: z.enum(["active", "suspended"]).optional(),
}).refine((value) => Object.keys(value).length > 0, "At least one field is required");

const adminModelUpdateSchema = z.object({
  id: z.string().min(1).max(200),
  enabled: z.boolean(),
});

const projectCreateSchema = z.object({
  id: z.string().min(1).max(120).regex(/^[A-Za-z0-9-]+$/),
  name: z.string().trim().min(1).max(80),
});

const projectUpdateSchema = z.object({
  name: z.string().trim().min(1).max(80),
});

async function ensureDefaultProject(userId) {
  const { error } = await supabaseAdmin.from("projects").upsert({
    user_id: userId,
    id: "default",
    name: "未命名项目",
  }, { onConflict: "user_id,id", ignoreDuplicates: true });
  if (error) throw error;
}

app.get("/api/projects", authenticate, async (request, response, next) => {
  try {
    await ensureUserProfile(request.user);
    await ensureDefaultProject(request.user.id);
    const { data, error } = await supabaseAdmin
      .from("projects")
      .select("id,name,created_at,updated_at")
      .eq("user_id", request.user.id)
      .is("archived_at", null)
      .order("created_at", { ascending: true });
    if (error) throw error;
    response.json({ projects: data || [] });
  } catch (error) { next(error); }
});

app.post("/api/projects", authenticate, async (request, response, next) => {
  try {
    await ensureUserProfile(request.user);
    const input = projectCreateSchema.parse(request.body);
    const { data, error } = await supabaseAdmin
      .from("projects")
      .insert({ user_id: request.user.id, id: input.id, name: input.name })
      .select("id,name,created_at,updated_at")
      .single();
    if (error) throw error;
    response.status(201).json({ project: data });
  } catch (error) { next(error); }
});

app.patch("/api/projects/:id", authenticate, async (request, response, next) => {
  try {
    const input = projectUpdateSchema.parse(request.body);
    const { data, error } = await supabaseAdmin
      .from("projects")
      .update({ name: input.name })
      .eq("user_id", request.user.id)
      .eq("id", request.params.id)
      .is("archived_at", null)
      .select("id,name,created_at,updated_at")
      .maybeSingle();
    if (error) throw error;
    if (!data) return response.status(404).json({ error: "Project not found" });
    return response.json({ project: data });
  } catch (error) { return next(error); }
});

app.delete("/api/projects/:id", authenticate, async (request, response, next) => {
  try {
    const { data, error } = await supabaseAdmin.rpc("archive_project", {
      p_user_id: request.user.id,
      p_project_id: request.params.id,
    });
    if (error?.message?.includes("CANNOT_ARCHIVE_LAST_PROJECT")) {
      throw new HttpError("At least one project must remain", { status: 409, code: "LAST_PROJECT" });
    }
    if (error?.message?.includes("PROJECT_NOT_FOUND")) {
      throw new HttpError("Project not found", { status: 404, code: "PROJECT_NOT_FOUND" });
    }
    if (error) throw error;
    response.json({ archived: request.params.id, fallbackProject: data });
  } catch (error) { next(error); }
});


const PLAN_CREDITS = { free: 100, pro: 2000, studio: 10000 };
const PLAN_LABELS = { free: "Free", pro: "Pro", studio: "Studio" };
const STATUS_LABELS = {
  completed: "\u6210\u529f",
  failed: "\u5931\u8d25",
  processing: "\u5904\u7406\u4e2d",
  reserved: "\u6392\u961f\u4e2d",
  active: "\u6b63\u5e38",
  suspended: "\u5df2\u6682\u505c",
};

function asDate(value) {
  return value ? new Date(value) : null;
}

function dayKey(value) {
  const date = asDate(value);
  if (!date || Number.isNaN(date.valueOf())) return "";
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: config.REPORT_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function relativeDayKey(offset = 0) {
  return dayKey(new Date(Date.now() + offset * 86_400_000));
}

function numberValue(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function trendPercent(current, previous) {
  if (!previous) return current ? 100 : 0;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

function durationSeconds(start, end) {
  const started = asDate(start);
  const finished = asDate(end);
  if (!started || !finished || Number.isNaN(started.valueOf()) || Number.isNaN(finished.valueOf())) return null;
  return Math.max(0, Math.round((finished - started) / 100) / 10);
}

async function fetchAllRows(queryPage, { pageSize = 1000, maxRows = 100000 } = {}) {
  const rows = [];
  for (let from = 0; from < maxRows; from += pageSize) {
    const { data, error } = await queryPage(from, from + pageSize - 1);
    if (error) throw error;
    const page = data || [];
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
  throw new HttpError("Admin reporting dataset is too large for in-process aggregation", {
    status: 503,
    code: "ADMIN_REPORT_LIMIT",
  });
}

async function loadAdminData() {
  const [profilesResult, tasksResult, modelsResult] = await Promise.all([
    fetchAllRows((from, to) => supabaseAdmin.from("profiles").select("id,email,full_name,role,plan,credits,status,created_at").order("created_at", { ascending: true }).range(from, to)),
    fetchAllRows((from, to) => supabaseAdmin.from("generation_tasks").select("id,user_id,model_id,prompt,image_count,status,credit_cost,provider_cost,error_message,created_at,completed_at").order("created_at", { ascending: false }).range(from, to)),
    supabaseAdmin.from("ai_models").select("id,name,provider,enabled,credit_cost").order("id"),
  ]);
  if (modelsResult.error) throw modelsResult.error;
  return { profiles: profilesResult, tasks: tasksResult, models: modelsResult.data || [] };
}

async function ensureUserProfile(user) {
  const profile = { id: user.id, email: user.email || "" };
  const fullName = user.user_metadata?.full_name;
  if (fullName) profile.full_name = fullName;
  const { error } = await supabaseAdmin.from("profiles").upsert(profile, { onConflict: "id" });
  if (error) throw error;
}

async function requireAdmin(request, response, next) {
  const { data, error } = await supabaseAdmin.from("profiles").select("role,status").eq("id", request.user.id).maybeSingle();
  if (error) return next(error);
  if (data?.role !== "admin" || data?.status !== "active") return response.status(403).json({ error: "Administrator access required" });
  return next();
}

app.patch("/api/admin/users/:id", authenticate, requireAdmin, async (request, response, next) => {
  try {
    const changes = adminUpdateSchema.parse(request.body);
    const { data, error } = await supabaseAdmin.from("profiles").update(changes).eq("id", request.params.id).select("id,email,full_name,role,plan,credits,status,created_at").single();
    if (error) throw error;
    response.json({ user: data });
  } catch (error) { next(error); }
});

app.patch("/api/admin/models", authenticate, requireAdmin, async (request, response, next) => {
  try {
    const changes = adminModelUpdateSchema.parse(request.body);
    const { data, error } = await supabaseAdmin
      .from("ai_models")
      .update({ enabled: changes.enabled })
      .eq("id", changes.id)
      .select("id,name,provider,badge,enabled,ratios,sizes,qualities,credit_cost")
      .single();
    if (error) throw error;
    response.json({ model: data });
  } catch (error) { next(error); }
});

app.get("/api/admin/overview", authenticate, requireAdmin, async (_request, response, next) => {
  try {
    const [{ profiles, tasks, models }, providerHealth] = await Promise.all([loadAdminData(), checkOpenRouter()]);
    const todayKey = relativeDayKey(0);
    const yesterdayKey = relativeDayKey(-1);
    const todayTasks = tasks.filter((task) => dayKey(task.created_at) === todayKey);
    const yesterdayTasks = tasks.filter((task) => dayKey(task.created_at) === yesterdayKey);
    const settledTasks = tasks.filter((task) => task.status === "completed" || task.status === "failed");
    const completedTasks = settledTasks.filter((task) => task.status === "completed");
    const successRate = settledTasks.length ? Math.round((completedTasks.length / settledTasks.length) * 1000) / 10 : 0;
    const spendToday = todayTasks.reduce((sum, task) => sum + numberValue(task.provider_cost), 0);
    const modelMap = new Map(models.map((model) => [model.id, model]));
    const dayBuckets = new Map();
    for (let index = 6; index >= 0; index -= 1) {
      dayBuckets.set(relativeDayKey(-index), 0);
    }
    for (const task of tasks) {
      const key = dayKey(task.created_at);
      if (dayBuckets.has(key)) dayBuckets.set(key, dayBuckets.get(key) + 1);
    }
    const usageCounts = new Map();
    for (const task of todayTasks) usageCounts.set(task.model_id, (usageCounts.get(task.model_id) || 0) + 1);
    const usageTotal = Array.from(usageCounts.values()).reduce((sum, count) => sum + count, 0);
    const modelUsage = Array.from(usageCounts.entries())
      .map(([modelId, count]) => ({ modelId, name: modelMap.get(modelId)?.name || modelId, count, percent: usageTotal ? Math.round((count / usageTotal) * 100) : 0 }))
      .sort((a, b) => b.count - a.count);
    const queueCount = tasks.filter((task) => task.status === "processing" || task.status === "reserved").length;
    response.json({
      stats: {
        generatedToday: todayTasks.length,
        generatedTrend: trendPercent(todayTasks.length, yesterdayTasks.length),
        availableAccounts: profiles.filter((profile) => profile.status === "active").length,
        totalUsers: profiles.length,
        successRate,
        recordedProviderCostToday: spendToday,
      },
      chart: Array.from(dayBuckets.entries()).map(([date, count]) => ({ date, count })),
      modelUsage,
      services: [
        { id: "openrouter", ok: providerHealth.ok, detail: providerHealth.ok ? "reachable" : "unavailable" },
        { id: "queue", ok: true, detail: String(queueCount) },
        { id: "database", ok: true, detail: String(profiles.length) },
      ],
    });
  } catch (error) { next(error); }
});

app.get("/api/admin/data/:type", authenticate, requireAdmin, async (request, response, next) => {
  try {
    const { profiles, tasks, models } = await loadAdminData();
    const modelMap = new Map(models.map((model) => [model.id, model]));
    const profileMap = new Map(profiles.map((profile) => [profile.id, profile]));
    if (request.params.type === "billing") {
      const rows = Object.keys(PLAN_CREDITS).map((plan) => {
        const planUsers = profiles.filter((profile) => (profile.plan || "free") === plan);
        const remainingCredits = planUsers.reduce((sum, profile) => sum + numberValue(profile.credits), 0);
        return {
          id: plan,
          tone: "ok",
          cells: [PLAN_LABELS[plan], String(PLAN_CREDITS[plan]), String(planUsers.length), String(remainingCredits), "\u542f\u7528"],
        };
      });
      return response.json({ headers: ["\u5957\u9910", "\u6708\u5ea6\u79ef\u5206", "\u7528\u6237\u6570", "\u5269\u4f59\u79ef\u5206", "\u72b6\u6001"], rows });
    }
    if (request.params.type === "logs") {
      const rows = tasks.slice(0, 100).map((task) => {
        const seconds = durationSeconds(task.created_at, task.completed_at);
        const status = STATUS_LABELS[task.status] || task.status;
        return {
          id: task.id,
          tone: task.status === "failed" ? "bad" : task.status === "processing" || task.status === "reserved" ? "warn" : "ok",
          cells: [
            task.id.slice(0, 8),
            profileMap.get(task.user_id)?.full_name || profileMap.get(task.user_id)?.email || "-",
            modelMap.get(task.model_id)?.name || task.model_id,
            seconds == null ? "-" : String(seconds) + "s",
            status,
          ],
        };
      });
      return response.json({ headers: ["\u8bf7\u6c42 ID", "\u7528\u6237", "\u6a21\u578b", "\u8017\u65f6", "\u72b6\u6001"], rows });
    }
    return response.status(404).json({ error: "Unknown data page" });
  } catch (error) { next(error); }
});

const THUMBNAIL_TRANSFORM = { width: 180, height: 180, resize: "cover", quality: 60 };

async function signGenerationAssets(assets = [], { thumbnailLimit = Infinity } = {}) {
  const bucket = supabaseAdmin.storage.from("generated-images");
  const validAssets = assets.filter((asset) => asset?.storage_path);
  if (!validAssets.length) return [];

  const paths = validAssets.map((asset) => asset.storage_path);
  const originals = new Map();
  const bulkSigned = await bucket.createSignedUrls(paths, 3600);
  if (!bulkSigned.error) {
    for (const item of bulkSigned.data || []) {
      if (item.path && item.signedUrl) originals.set(item.path, item.signedUrl);
    }
  }

  const signedAssets = await Promise.all(validAssets.map(async (asset, index) => {
    let url = originals.get(asset.storage_path);
    if (!url) {
      const { data, error } = await bucket.createSignedUrl(asset.storage_path, 3600);
      if (error) return null;
      url = data?.signedUrl;
    }
    if (!url) return null;

    let thumbnailUrl = url;
    if (index < thumbnailLimit && /^image\//.test(asset.mime_type || "")) {
      const { data } = await bucket.createSignedUrl(asset.storage_path, 3600, { transform: THUMBNAIL_TRANSFORM });
      thumbnailUrl = data?.signedUrl || url;
    }
    return { url, thumbnailUrl, mimeType: asset.mime_type, byteSize: asset.byte_size };
  }));

  return signedAssets.filter(Boolean);
}

app.get("/api/generations", authenticate, async (request, response, next) => {
  try {
    const { data, error } = await supabaseAdmin
      .from("generation_tasks")
      .select("id,user_id,model_id,prompt,parameters,image_count,status,credit_cost,error_message,created_at,completed_at,generation_assets(storage_path,mime_type,byte_size)")
      .eq("user_id", request.user.id)
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) throw error;
    const tasks = await Promise.all((data || []).map(async (task) => ({
      ...task,
      generation_assets: undefined,
      assets: await signGenerationAssets(task.generation_assets, { thumbnailLimit: 1 }),
    })));
    response.json({ tasks });
  } catch (error) { next(error); }
});

app.delete("/api/generations/:id", authenticate, async (request, response, next) => {
  try {
    const { data: task, error } = await supabaseAdmin
      .from("generation_tasks")
      .select("id,user_id,generation_assets(storage_path)")
      .eq("id", request.params.id)
      .eq("user_id", request.user.id)
      .maybeSingle();
    if (error) throw error;
    if (!task) return response.status(404).json({ error: "Generation not found" });

    const storagePaths = (task.generation_assets || []).map((asset) => asset.storage_path).filter(Boolean);
    const { error: deleteError } = await supabaseAdmin
      .from("generation_tasks")
      .delete()
      .eq("id", task.id)
      .eq("user_id", request.user.id);
    if (deleteError) throw deleteError;

    let storageCleanupPending = false;
    if (storagePaths.length) {
      const { error: storageError } = await supabaseAdmin.storage.from("generated-images").remove(storagePaths);
      if (storageError) {
        storageCleanupPending = true;
        request.log.warn({ err: storageError, taskId: task.id }, "generation storage cleanup deferred");
      }
    }
    return response.json({ deleted: task.id, storageCleanupPending });
  } catch (error) { return next(error); }
});


app.post("/api/generations", authenticate, limitGenerationRequests, async (request, response, next) => {
  const controller = new AbortController();
  const onAborted = () => controller.abort();
  const onClosed = () => {
    if (!response.writableEnded) controller.abort();
  };
  request.once("aborted", onAborted);
  response.once("close", onClosed);
  try {
    await ensureUserProfile(request.user);
    const result = await generateForUser(request.user.id, generationSchema.parse(request.body), { signal: controller.signal });
    response.status(201).json(result);
  } catch (error) {
    next(error);
  } finally {
    request.removeListener("aborted", onAborted);
    response.removeListener("close", onClosed);
  }
});

app.get("/api/generations/:id", authenticate, async (request, response, next) => {
  try {
    const { data: task, error } = await supabaseAdmin.from("generation_tasks").select("id,user_id,model_id,prompt,parameters,image_count,status,credit_cost,error_message,created_at,completed_at,generation_assets(storage_path,mime_type)").eq("id", request.params.id).eq("user_id", request.user.id).maybeSingle();
    if (error) throw error;
    if (!task) return response.status(404).json({ error: "Generation not found" });
    const assets = await signGenerationAssets(task.generation_assets);
    return response.json({ ...task, generation_assets: undefined, assets });
  } catch (error) { return next(error); }
});

app.use(express.static(dist, { maxAge: config.NODE_ENV === "production" ? "1y" : 0, index: false }));
app.get("/{*path}", (_request, response) => response.sendFile(path.join(dist, "index.html")));

app.use((error, request, response, _next) => {
  request.log.error({ err: error }, "request failed");
  if (error?.name === "ZodError") return response.status(400).json({ error: "Invalid request parameters", details: error.issues });
  if (error?.type === "entity.too.large") {
    return response.status(413).json({ error: `Request body is too large; each reference image must be at most ${Math.round(config.MAX_REFERENCE_IMAGE_BYTES / 1024 / 1024)} MB` });
  }
  const rawMessage = error?.name === "AbortError" ? "Generation timed out" : error?.message || "Internal server error";
  const code = error?.code || (/INSUFFICIENT_CREDITS_OR_INACTIVE/.test(rawMessage) ? "INSUFFICIENT_CREDITS_OR_INACTIVE" : /MODEL_UNAVAILABLE/.test(rawMessage) ? "MODEL_UNAVAILABLE" : null);
  const safeCodes = new Set([
    "INSUFFICIENT_CREDITS_OR_INACTIVE", "MODEL_UNAVAILABLE", "GENERATION_USER_LIMIT",
    "GENERATION_QUEUE_FULL", "GENERATION_RATE_LIMIT", "GENERATION_TIMEOUT", "GENERATION_CANCELLED",
    "GENERATION_FINALIZATION_UNKNOWN",
    "LAST_PROJECT", "PROJECT_NOT_FOUND",
    "ADMIN_REPORT_LIMIT",
  ]);
  const safeCode = safeCodes.has(code) ? code : null;
  const message = safeCode && error instanceof HttpError
    ? rawMessage
    : safeCode === "INSUFFICIENT_CREDITS_OR_INACTIVE"
      ? "\u8d26\u6237\u672a\u6fc0\u6d3b\u6216\u5269\u4f59\u79ef\u5206\u4e0d\u8db3\uff0c\u8bf7\u68c0\u67e5\u8d26\u6237\u72b6\u6001\u548c\u79ef\u5206\u4f59\u989d\u3002"
      : safeCode === "MODEL_UNAVAILABLE"
        ? "\u8be5\u6a21\u578b\u5f53\u524d\u672a\u542f\u7528\u6216\u4e0d\u53ef\u7528\u3002"
        : "Internal server error";
  const status = safeCode
    ? error?.status || (safeCode === "INSUFFICIENT_CREDITS_OR_INACTIVE" ? 402 : safeCode === "MODEL_UNAVAILABLE" ? 400 : 500)
    : error?.name === "AbortError" ? 499 : 500;
  return response.status(status).json({
    error: message,
    ...(safeCode ? { code: safeCode } : {}),
    ...(safeCode && error?.details ? { details: error.details } : {}),
    ...(status >= 500 ? { requestId: request.id } : {}),
  });
});

const server = app.listen(config.PORT, "0.0.0.0", () => logger.info({ port: config.PORT }, "Prism server listening"));
function shutdown(signal) {
  logger.info({ signal }, "shutting down");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
