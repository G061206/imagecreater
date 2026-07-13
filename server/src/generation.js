import crypto from "node:crypto";
import { z } from "zod";
import { config } from "./config.js";
import { collectImageCandidates, readImage, uniqueImages } from "./image-source.js";
import { GenerationLimiter, HttpError } from "./limits.js";
import { supabaseAdmin } from "./supabase.js";

const referenceImageSchema = z.string()
  .max(Math.ceil(config.MAX_REFERENCE_IMAGE_BYTES * 4 / 3) + 256)
  .regex(/^(?:data:image\/(?:png|jpeg|webp);base64,|https:\/\/)/)
  .refine((value) => {
    if (!value.startsWith("data:")) return value.length <= 4096;
    const encoded = value.slice(value.indexOf(",") + 1).replace(/\s/g, "");
    return encoded.length <= Math.ceil(config.MAX_REFERENCE_IMAGE_BYTES * 4 / 3) + 4;
  }, "Reference image exceeds the configured size limit");

export const generationSchema = z.object({
  modelId: z.string().min(1).max(200),
  prompt: z.string().trim().min(1).max(2000),
  ratio: z.enum(["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"]),
  size: z.enum(["1K", "2K", "4K", "1024", "1536", "2048"]),
  quality: z.enum(["标准", "高清", "超高清"]),
  count: z.number().int().min(1).max(4),
  referenceImages: z.array(referenceImageSchema).max(4).optional().default([]),
  negativePrompt: z.string().trim().max(1000).optional().default(""),
  seed: z.number().int().min(0).max(2147483647).optional(),
  clientRequestId: z.string().min(1).max(100).regex(/^client-[A-Za-z0-9-]+$/).optional(),
  projectId: z.string().min(1).max(120).optional(),
  projectName: z.string().trim().max(80).optional(),
  editSourceTaskId: z.string().uuid().optional(),
  editInstruction: z.string().trim().max(1000).optional(),
});

const slots = new GenerationLimiter({
  maxActive: config.MAX_CONCURRENT_GENERATIONS,
  maxQueue: config.MAX_GENERATION_QUEUE,
  maxPerUser: config.MAX_CONCURRENT_GENERATIONS_PER_USER,
});
const QUALITY_MAP = { 标准: "standard", 高清: "medium", 超高清: "high" };
const LEGACY_MODEL_IDS = new Map([
  ["openai/gpt-5.4-image-2", "openai/gpt-image-2"],
]);

function normalizeInput(input) {
  return { ...input, modelId: LEGACY_MODEL_IDS.get(input.modelId) || input.modelId };
}

function openRouterBaseUrl() {
  return config.OPENROUTER_BASE_URL.replace(/\/$/, "");
}

function buildPrompt(input, { forceImageOutput = true } = {}) {
  return [
    input.prompt,
    forceImageOutput ? "Return the generated image as an image output. Do not return only a text description." : "",
    input.negativePrompt ? `Avoid: ${input.negativePrompt}` : "",
    input.seed !== undefined ? `Seed: ${input.seed}` : "",
  ].filter(Boolean).join("\n");
}

function chatContent(input) {
  const prompt = buildPrompt(input);
  return input.referenceImages?.length
    ? [{ type: "text", text: prompt }, ...input.referenceImages.map((url) => ({ type: "image_url", image_url: { url } }))]
    : prompt;
}

function chatImageConfig(input) {
  return { aspect_ratio: input.ratio, image_size: input.size };
}

function buildOpenAiGptImage2Request(input) {
  return {
    label: "openai-gpt-image-2",
    endpointPath: "/images",
    body: {
      model: "openai/gpt-image-2",
      prompt: buildPrompt(input, { forceImageOutput: false }),
      n: input.count,
    },
    extractImages: extractImagesEndpointImages,
  };
}

function buildGeminiFlashImageRequest(input) {
  return buildGeminiImageRequest(input, "gemini-flash-image");
}

function buildGeminiProImageRequest(input) {
  return buildGeminiImageRequest(input, "gemini-pro-image");
}

function buildGeminiPreviewImageRequest(input) {
  return buildGeminiImageRequest(input, "gemini-preview-image");
}

function buildGeminiImageRequest(input, label) {
  return {
    label,
    endpointPath: "/chat/completions",
    body: {
      model: input.modelId,
      messages: [{ role: "user", content: chatContent(input) }],
      modalities: ["image", "text"],
      max_tokens: config.OPENROUTER_MAX_TOKENS,
      image_config: chatImageConfig(input),
      quality: QUALITY_MAP[input.quality] || "standard",
      n: input.count,
    },
    extractImages: extractChatCompletionImages,
  };
}

function buildGrokImagineQualityRequest(input) {
  return {
    label: "grok-imagine-image-quality",
    endpointPath: "/chat/completions",
    body: {
      model: "x-ai/grok-imagine-image-quality",
      messages: [{ role: "user", content: chatContent(input) }],
      modalities: ["image"],
      image_config: chatImageConfig(input),
      quality: QUALITY_MAP[input.quality] || "standard",
      n: input.count,
    },
    extractImages: extractChatCompletionImages,
  };
}

function buildFluxKontextRequest(input) {
  return buildImageOnlyChatRequest(input, "flux-kontext-max");
}

function buildFlux2KleinRequest(input) {
  return buildImageOnlyChatRequest(input, "flux-2-klein-4b");
}

function buildSeedream45Request(input) {
  return buildImageOnlyChatRequest(input, "seedream-4-5");
}

function buildFlux2MaxRequest(input) {
  return buildImageOnlyChatRequest(input, "flux-2-max");
}

function buildImageOnlyChatRequest(input, label) {
  return {
    label,
    endpointPath: "/chat/completions",
    body: {
      model: input.modelId,
      messages: [{ role: "user", content: chatContent(input) }],
      modalities: ["image"],
      image_config: chatImageConfig(input),
      quality: QUALITY_MAP[input.quality] || "standard",
      n: input.count,
    },
    extractImages: extractChatCompletionImages,
  };
}

function buildChatImageModelRequest(input, label) {
  return {
    label,
    endpointPath: "/chat/completions",
    body: {
      model: input.modelId,
      messages: [{ role: "user", content: chatContent(input) }],
      modalities: ["image", "text"],
      max_tokens: config.OPENROUTER_MAX_TOKENS,
      image_config: chatImageConfig(input),
      quality: QUALITY_MAP[input.quality] || "standard",
      n: input.count,
    },
    extractImages: extractChatCompletionImages,
  };
}

function buildGenericChatImageRequest(input) {
  return buildChatImageModelRequest(input, "generic-chat-image");
}

const MODEL_CALLERS = new Map([
  ["openai/gpt-image-2", buildOpenAiGptImage2Request],
  ["google/gemini-3.1-flash-image", buildGeminiFlashImageRequest],
  ["google/gemini-3-pro-image", buildGeminiProImageRequest],
  ["google/gemini-2.5-flash-image-preview", buildGeminiPreviewImageRequest],
  ["x-ai/grok-imagine-image-quality", buildGrokImagineQualityRequest],
  ["black-forest-labs/flux.1-kontext-max", buildFluxKontextRequest],
  ["black-forest-labs/flux.2-klein-4b", buildFlux2KleinRequest],
  ["bytedance-seed/seedream-4.5", buildSeedream45Request],
  ["black-forest-labs/flux.2-max", buildFlux2MaxRequest],
]);

function buildModelRequest(input) {
  const build = MODEL_CALLERS.get(input.modelId) || buildGenericChatImageRequest;
  return build(input);
}

function extractImagesEndpointImages(payload) {
  const images = [];
  for (const item of Array.isArray(payload?.data) ? payload.data : []) {
    collectImageCandidates(item, images);
  }
  collectImageCandidates(payload, images);
  return uniqueImages(images);
}

function extractChatCompletionImages(payload) {
  const images = [];
  for (const choice of Array.isArray(payload?.choices) ? payload.choices : []) {
    const message = choice?.message || {};
    collectImageCandidates(message.images, images, new Set(), true);
    collectImageCandidates(message.content, images);
  }
  collectImageCandidates(payload, images);
  return uniqueImages(images);
}

function describeProviderShape(value, depth = 0, seen = new Set()) {
  if (value === null || value === undefined) return String(value);
  if (typeof value === "string") return value.length > 80 ? "string(" + value.length + ")" : "string";
  if (typeof value !== "object") return typeof value;
  if (seen.has(value)) return "[circular]";
  if (depth >= 5) return Array.isArray(value) ? "array(" + value.length + ")" : "object";
  seen.add(value);
  if (Array.isArray(value)) return value.slice(0, 3).map((item) => describeProviderShape(item, depth + 1, seen));
  return Object.fromEntries(Object.entries(value).slice(0, 20).map(([key, item]) => [key, describeProviderShape(item, depth + 1, seen)]));
}

async function callOpenRouter(modelRequest, signal) {
  const response = await fetch(`${openRouterBaseUrl()}${modelRequest.endpointPath}`, {
    method: "POST",
    signal,
    headers: {
      Authorization: `Bearer ${config.OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
      "HTTP-Referer": config.APP_URL || "http://localhost",
      "X-Title": config.APP_NAME,
    },
    body: JSON.stringify(modelRequest.body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.error?.message || `OpenRouter ${modelRequest.label} request failed (${response.status})`);
  return payload;
}

const extensionFor = (mimeType) => ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" })[mimeType];
const CREDIT_MULTIPLIERS = { "\u6807\u51c6": 1, "\u9ad8\u6e05": 2, "\u8d85\u9ad8\u6e05": 4 };

class GenerationUserStateError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "GenerationUserStateError";
    this.code = "INSUFFICIENT_CREDITS_OR_INACTIVE";
    this.status = 402;
    this.details = details;
  }
}

async function describeCreditGateFailure(userId, input) {
  const [{ data: profile }, { data: model }] = await Promise.all([
    supabaseAdmin.from("profiles").select("credits,status").eq("id", userId).maybeSingle(),
    supabaseAdmin.from("ai_models").select("credit_cost").eq("id", input.modelId).maybeSingle(),
  ]);
  const multiplier = CREDIT_MULTIPLIERS[input.quality] || 1;
  const requiredCredits = Number(model?.credit_cost || 0) * multiplier * input.count;
  if (!profile) {
    return { message: "\u8d26\u6237\u8d44\u6599\u5c1a\u672a\u521d\u59cb\u5316\uff0c\u8bf7\u91cd\u65b0\u767b\u5f55\u540e\u518d\u8bd5\u3002", details: { requiredCredits } };
  }
  if (profile.status !== "active") {
    return {
      message: "\u8d26\u6237\u5df2\u88ab\u6682\u505c\uff0c\u8bf7\u5148\u6062\u590d\u8d26\u6237\u72b6\u6001\u540e\u518d\u751f\u6210\u56fe\u50cf\u3002",
      details: { credits: profile.credits, status: profile.status, requiredCredits },
    };
  }
  return {
    message: `\u5269\u4f59\u79ef\u5206\u4e0d\u8db3\uff1a\u5f53\u524d ${profile.credits ?? 0}\uff0c\u672c\u6b21\u9700\u8981 ${requiredCredits || "\u672a\u77e5"}\u3002`,
    details: { credits: profile.credits, status: profile.status, requiredCredits },
  };
}

async function reserve(userId, input) {
  const { data, error } = await supabaseAdmin.rpc("reserve_generation_task", {
    p_user_id: userId,
    p_model_id: input.modelId,
    p_prompt: input.prompt,
    p_parameters: { ratio: input.ratio, size: input.size, quality: input.quality, reference_count: input.referenceImages?.length || 0, negative_prompt: input.negativePrompt || null, seed: input.seed ?? null, client_request_id: input.clientRequestId || null, project_id: input.projectId || null, project_name: input.projectName || null, edit_source_task_id: input.editSourceTaskId || null, edit_instruction: input.editInstruction || null },
    p_image_count: input.count,
  });
  if (error?.message?.includes("INSUFFICIENT_CREDITS_OR_INACTIVE")) {
    const failure = await describeCreditGateFailure(userId, input).catch(() => ({
      message: "\u8d26\u6237\u672a\u6fc0\u6d3b\u6216\u5269\u4f59\u79ef\u5206\u4e0d\u8db3\uff0c\u8bf7\u68c0\u67e5\u8d26\u6237\u72b6\u6001\u548c\u79ef\u5206\u4f59\u989d\u3002",
      details: {},
    }));
    throw new GenerationUserStateError(failure.message, failure.details);
  }
  if (error) throw new Error(error.message);
  return data;
}

export async function generateForUser(userId, rawInput, { signal: requestSignal } = {}) {
  const input = normalizeInput(rawInput);
  let reservation;
  let acquired = false;
  let completed = false;
  let completionUnknown = false;
  const uploaded = [];
  const controller = new AbortController();
  let timedOut = false;
  const onRequestAbort = () => controller.abort(requestSignal?.reason);
  requestSignal?.addEventListener("abort", onRequestAbort, { once: true });
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, config.REQUEST_TIMEOUT_MS * input.count);
  try {
    await slots.acquire(userId, controller.signal);
    acquired = true;
    reservation = await reserve(userId, input);
    const providerPayloads = [];
    const images = [];
    for (let index = 0; index < input.count; index += 1) {
      const requestInput = { ...input, count: 1, ...(input.seed !== undefined ? { seed: input.seed + index } : {}) };
      const modelRequest = buildModelRequest(requestInput);
      const payload = await callOpenRouter(modelRequest, controller.signal);
      providerPayloads.push(payload);
      const payloadImages = modelRequest.extractImages(payload);
      if (!payloadImages.length) throw new Error(`The ${modelRequest.label} call returned no recognizable image. Endpoint: ${modelRequest.endpointPath}. Response shape: ${JSON.stringify(describeProviderShape(payload))}`);
      images.push(payloadImages[0]);
    }

    for (const image of images) {
      const { mimeType, bytes } = await readImage(image, controller.signal);
      const storagePath = `${userId}/${reservation.task_id}/${crypto.randomUUID()}.${extensionFor(mimeType)}`;
      const { error } = await supabaseAdmin.storage.from("generated-images").upload(storagePath, bytes, { contentType: mimeType, upsert: false });
      if (error) throw error;
      uploaded.push({ storagePath, mimeType, byteSize: bytes.length });
    }

    const { error: assetError } = await supabaseAdmin.from("generation_assets").insert(uploaded.map((asset) => ({ task_id: reservation.task_id, storage_path: asset.storagePath, mime_type: asset.mimeType, byte_size: asset.byteSize })));
    if (assetError) throw assetError;
    const assets = await Promise.all(uploaded.map(async (asset) => {
      const { data, error } = await supabaseAdmin.storage.from("generated-images").createSignedUrl(asset.storagePath, 3600);
      if (error || !data?.signedUrl) throw error || new Error("Unable to sign generated image");
      return { url: data.signedUrl, mimeType: asset.mimeType };
    }));
    const providerRequestIds = providerPayloads.map((payload) => payload?.id).filter(Boolean).map(String);
    const providerCost = providerPayloads.reduce((sum, payload) => sum + (Number(payload?.usage?.cost ?? 0) || 0), 0);
    const { error: completeError } = await supabaseAdmin.rpc("complete_generation_task", { p_task_id: reservation.task_id, p_provider_request_ids: providerRequestIds, p_provider_cost: providerCost || null });
    if (completeError) {
      const { data: taskState, error: stateError } = await supabaseAdmin
        .from("generation_tasks")
        .select("status")
        .eq("id", reservation.task_id)
        .maybeSingle();
      if (taskState?.status === "completed") {
        completed = true;
        return { taskId: reservation.task_id, creditCost: reservation.credit_cost, creditsRemaining: reservation.credits_remaining, assets };
      }
      if (stateError || !taskState) {
        completionUnknown = true;
        throw new HttpError("Generation finalization could not be confirmed; refresh the library before retrying", {
          status: 503,
          code: "GENERATION_FINALIZATION_UNKNOWN",
        });
      }
      throw completeError;
    }
    completed = true;
    return { taskId: reservation.task_id, creditCost: reservation.credit_cost, creditsRemaining: reservation.credits_remaining, assets };
  } catch (error) {
    if (reservation?.task_id && !completed && !completionUnknown) {
      await supabaseAdmin.from("generation_assets").delete().eq("task_id", reservation.task_id);
      await supabaseAdmin.rpc("fail_generation_task", {
        p_task_id: reservation.task_id,
        p_error_message: error.name === "AbortError" ? timedOut ? "Generation timed out" : "Generation request cancelled" : error.message,
        p_refund: true,
      });
    }
    if (uploaded.length && !completed && !completionUnknown) {
      await supabaseAdmin.storage.from("generated-images").remove(uploaded.map((asset) => asset.storagePath));
    }
    if (error?.name === "AbortError") {
      throw new HttpError(timedOut ? "Generation timed out" : "Generation request cancelled", {
        status: timedOut ? 504 : 499,
        code: timedOut ? "GENERATION_TIMEOUT" : "GENERATION_CANCELLED",
      });
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    requestSignal?.removeEventListener("abort", onRequestAbort);
    if (acquired) slots.release(userId);
  }
}
