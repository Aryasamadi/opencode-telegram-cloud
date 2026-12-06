import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { reconcileModels } from "../scripts/refresh-providers.mjs";
import { resolveApiKey } from "../scripts/provider-manager.mjs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "refresh-providers.mjs");

// The mock /models server lives in this process, so the child must run
// asynchronously — spawnSync would block the event loop that answers it.
function runAsync(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: REPO_ROOT, env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => resolve({ status: -1, stdout, stderr: stderr + error.message }));
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("reconcileModels adds new ids, removes stale ones, preserves existing entries", () => {
  const existing = {
    keep: { name: "Keep", capabilities: { reasoning: { supported: true } }, limit: { context: 100, output: 10 }, variants: { low: { reasoningEffort: "low" } } },
    stale: { name: "Stale" },
  };
  const { models, added, removed } = reconcileModels(existing, ["keep", "fresh"]);
  assert.deepEqual(added, ["fresh"]);
  assert.deepEqual(removed, ["stale"]);
  assert.equal(models.keep, existing.keep, "existing entry object preserved by reference");
  assert.deepEqual(models.fresh, { name: "fresh" });
  assert.equal(models.stale, undefined);
  assert.equal(existing.keep.capabilities.reasoning.supported, true);
});

test("resolveApiKey handles literals and {env:NAME} references", () => {
  assert.equal(resolveApiKey(" literal ", {}), "literal");
  assert.equal(resolveApiKey("{env:MY_KEY}", { MY_KEY: " from-env " }), "from-env");
  assert.equal(resolveApiKey("{env:MISSING}", {}), "");
  assert.equal(resolveApiKey("", {}), "");
});

test("refresh CLI updates models from /models, keeps settings, and never prints the key", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "refresh-providers-"));
  const configPath = path.join(dir, "opencode.json");
  const server = createServer((req, res) => {
    assert.equal(req.url, "/v1/models");
    assert.equal(req.headers.authorization, "Bearer refresh-secret");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "keep-model" }, { id: "new-model" }] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await writeFile(configPath, JSON.stringify({ provider: {
      p1: {
        npm: "@ai-sdk/openai-compatible",
        name: "P1",
        options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "refresh-secret" },
        models: {
          "keep-model": { name: "Kept", limit: { context: 100, output: 10 } },
          "gone-model": { name: "Gone" },
        },
      },
    } }));
    const env = { ...process.env, OPENCODE_CONFIG_FILE: configPath };
    const run = (args) => runAsync(args, env);

    const dry = await run(["--dry-run"]);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /\+1 added, -1 removed/);
    assert.match(dry.stdout, /Dry run: config not written/);
    assert.doesNotMatch(dry.stdout + dry.stderr, /refresh-secret/);
    const untouched = JSON.parse(await readFile(configPath, "utf8"));
    assert.deepEqual(Object.keys(untouched.provider.p1.models).sort(), ["gone-model", "keep-model"]);

    const apply = await run([]);
    assert.equal(apply.status, 0, apply.stderr);
    assert.doesNotMatch(apply.stdout + apply.stderr, /refresh-secret/);
    const written = JSON.parse(await readFile(configPath, "utf8"));
    assert.deepEqual(Object.keys(written.provider.p1.models).sort(), ["keep-model", "new-model"]);
    assert.deepEqual(written.provider.p1.models["keep-model"], { name: "Kept", limit: { context: 100, output: 10 } });
    assert.deepEqual(written.provider.p1.models["new-model"], { name: "new-model" });
    assert.equal(written.provider.p1.options.apiKey, "refresh-secret", "key untouched");
    assert.equal(written.provider.p1.name, "P1");

    const again = await run([]);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /already up to date/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("one unreachable provider does not block another; {env:} keys resolve in memory", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "refresh-providers-env-"));
  const configPath = path.join(dir, "opencode.json");
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer from-env");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "env-model" }] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await writeFile(configPath, JSON.stringify({ provider: {
      good: {
        options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "{env:REFRESH_TEST_KEY}" },
        models: { "old-model": { name: "Old" } },
      },
      broken: {
        options: { baseURL: "http://127.0.0.1:1/v1", apiKey: "broken-key" },
        models: { "stay-model": { name: "Stay" } },
      },
    } }));
    const env = { ...process.env, OPENCODE_CONFIG_FILE: configPath, REFRESH_TEST_KEY: "from-env" };
    const result = await runAsync([], env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /good: 1 model\(s\), \+1 added, -1 removed/);
    assert.match(result.stdout, /broken: refresh failed/);
    assert.doesNotMatch(result.stdout + result.stderr, /from-env|broken-key/);
    const written = JSON.parse(await readFile(configPath, "utf8"));
    assert.deepEqual(Object.keys(written.provider.good.models), ["env-model"]);
    assert.deepEqual(Object.keys(written.provider.broken.models), ["stay-model"], "failed provider untouched");
    assert.equal(written.provider.good.options.apiKey, "{env:REFRESH_TEST_KEY}", "env reference not replaced on disk");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("--id limits refresh to the requested provider", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "refresh-providers-id-"));
  const configPath = path.join(dir, "opencode.json");
  const calls = [];
  const server = createServer((req, res) => {
    calls.push(req.url);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "fresh-model" }] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await writeFile(configPath, JSON.stringify({ provider: {
      a: { options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "k" }, models: { "old-a": { name: "A" } } },
      b: { options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "k" }, models: { "old-b": { name: "B" } } },
    } }));
    const env = { ...process.env, OPENCODE_CONFIG_FILE: configPath };
    const result = await runAsync(["--id", "a"], env);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(calls, ["/v1/models"]);
    const written = JSON.parse(await readFile(configPath, "utf8"));
    assert.deepEqual(Object.keys(written.provider.a.models), ["fresh-model"]);
    assert.deepEqual(Object.keys(written.provider.b.models), ["old-b"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
