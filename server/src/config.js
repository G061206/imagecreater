import { z } from "zod";

const timeZoneSchema = z.string().min(1).max(100).refine((value) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}, "Invalid IANA time zone");

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(20),
  OPENROUTER_API_KEY: z.string().startsWith("sk-or-"),
  OPENROUTER_BASE_URL: z.string().url().default("https://openrouter.ai/api/v1"),
  OPENROUTER_MAX_TOKENS: z.coerce.number().int().min(16).max(8192).default(1024),
  APP_URL: z.string().url().optional(),
  APP_NAME: z.string().min(1).default("Prism Image Studio"),
  REQUEST_TIMEOUT_MS: z.coerce.number().int().min(10000).max(600000).default(180000),
  MAX_CONCURRENT_GENERATIONS: z.coerce.number().int().min(1).max(50).default(4),
  MAX_CONCURRENT_GENERATIONS_PER_USER: z.coerce.number().int().min(1).max(10).default(2),
  MAX_GENERATION_QUEUE: z.coerce.number().int().min(0).max(1000).default(20),
  GENERATION_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(1000).default(12),
  MAX_REFERENCE_IMAGE_BYTES: z.coerce.number().int().min(262144).max(20971520).default(5242880),
  OPENROUTER_HEALTH_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(8000),
  REPORT_TIMEZONE: timeZoneSchema.default("Asia/Shanghai"),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const fields = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
  throw new Error(`Invalid server configuration: ${fields}`);
}
export const config = parsed.data;
