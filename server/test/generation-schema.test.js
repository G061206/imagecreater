import test from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key-value";
process.env.OPENROUTER_API_KEY = "sk-or-test-key-value";
process.env.MAX_REFERENCE_IMAGE_BYTES = "262144";

const { generationSchema } = await import("../src/generation.js");

const validInput = {
  modelId: "openai/gpt-image-2",
  prompt: "test",
  ratio: "1:1",
  size: "1024",
  quality: "标准",
  count: 1,
};

test("generation schema accepts HTTPS references and rejects HTTP", () => {
  assert.equal(generationSchema.parse({ ...validInput, referenceImages: ["https://images.example/reference.png"] }).referenceImages.length, 1);
  assert.throws(() => generationSchema.parse({ ...validInput, referenceImages: ["http://127.0.0.1/reference.png"] }));
});

test("generation schema rejects oversized inline references", () => {
  const oversized = `data:image/png;base64,${"A".repeat(Math.ceil(262144 * 4 / 3) + 10)}`;
  assert.throws(() => generationSchema.parse({ ...validInput, referenceImages: [oversized] }));
});
