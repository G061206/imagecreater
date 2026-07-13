import { readdir } from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";

async function javascriptFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await javascriptFiles(fullPath));
    else if (/\.[cm]?js$/.test(entry.name)) files.push(fullPath);
  }
  return files;
}

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status || 1);
}

const files = [
  ...await javascriptFiles(path.resolve("server/src")),
  ...await javascriptFiles(path.resolve("server/test")),
  ...await javascriptFiles(path.resolve("scripts")),
];

for (const file of files) run(process.execPath, ["--check", file]);
run(process.execPath, [path.resolve("node_modules/eslint/bin/eslint.js"), "."]);
run(process.execPath, ["--test", ...files.filter((file) => file.includes(`${path.sep}server${path.sep}test${path.sep}`))]);

run(process.execPath, [path.resolve("node_modules/vite/bin/vite.js"), "build", "--config", "app/vite.config.mjs"]);
