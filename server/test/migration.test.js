import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const migration = await readFile(new URL("../../supabase/migrations/20260710094420_persist_projects_and_harden_generation_cleanup.sql", import.meta.url), "utf8");

test("project migration keeps the table server-only with RLS enabled", () => {
  assert.match(migration, /alter table public\.projects enable row level security/i);
  assert.match(migration, /revoke all on table public\.projects from public, anon, authenticated/i);
  assert.match(migration, /grant select, insert, update on table public\.projects to service_role/i);
});

test("cleanup migration removes asset rows before refunding a failed task", () => {
  const deletePosition = migration.indexOf("delete from public.generation_assets");
  const refundPosition = migration.indexOf("set credits = credits + v_task.credit_cost");
  assert.ok(deletePosition >= 0);
  assert.ok(refundPosition > deletePosition);
});

test("project archive uses ordered row locking and migrates task parameters", () => {
  assert.match(migration, /order by project\.id\s+for update/i);
  assert.match(migration, /update public\.generation_tasks task/i);
  assert.match(migration, /'\{project_id\}'/i);
});
