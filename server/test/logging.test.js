import test from "node:test";
import assert from "node:assert/strict";
import pino from "pino";
import { LOGGER_OPTIONS } from "../src/logging.js";

test("authorization headers are removed from structured logs", () => {
  let output = "";
  const logger = pino(LOGGER_OPTIONS, { write(value) { output += value; } });
  logger.info({ req: { headers: { authorization: "Bearer secret-token", accept: "application/json" } } }, "request");
  const record = JSON.parse(output);
  assert.equal(record.req.headers.authorization, undefined);
  assert.equal(record.req.headers.accept, "application/json");
  assert.equal(output.includes("secret-token"), false);
});
