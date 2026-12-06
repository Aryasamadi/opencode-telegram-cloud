import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL as toFileUrl } from "node:url";

import {
  AGENT_SWITCH_TIMEOUT_MS,
  buildAgentSwitchUrl,
  buildAuthHeader,
  requestAgentSwitch,
} from "../scripts/agent-switch-request.mjs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

test("the auth header carries the server credentials", () => {
  const header = buildAuthHeader({ username: "opencode", password: "secret" });
  assert.equal(header, `Basic ${Buffer.from("opencode:secret").toString("base64")}`);
  // A server without a password needs no credentials.
  assert.equal(buildAuthHeader({ username: "opencode" }), undefined);
  assert.equal(buildAuthHeader(undefined), undefined);
  assert.equal(buildAuthHeader({ password: "" }), undefined);
});

test("the switch URL targets the public agent endpoint", () => {
  assert.equal(
    buildAgentSwitchUrl("http://127.0.0.1:4096", "ses_abc"),
    "http://127.0.0.1:4096/api/session/ses_abc/agent",
  );
  // A trailing slash must not double up.
  assert.equal(
    buildAgentSwitchUrl("http://127.0.0.1:4096/", "ses_abc"),
    "http://127.0.0.1:4096/api/session/ses_abc/agent",
  );
  // The session id is encoded, so a hostile id cannot escape the path.
  assert.equal(
    buildAgentSwitchUrl("http://127.0.0.1:4096", "ses/../admin"),
    "http://127.0.0.1:4096/api/session/ses%2F..%2Fadmin/agent",
  );
});

test("a successful switch is reported as accepted", async () => {
  const calls = [];
  const result = await requestAgentSwitch({
    serverUrl: "http://127.0.0.1:4096",
    auth: "Basic abc",
    sessionID: "ses_abc",
    agent: "build",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 204 };
    },
  });
  assert.deepEqual(result, { ok: true, status: 204 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:4096/api/session/ses_abc/agent");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  assert.equal(calls[0].init.headers.Authorization, "Basic abc");
  assert.deepEqual(JSON.parse(calls[0].init.body), { agent: "build" });
});

test("a rejected switch is reported as failed, not thrown", async () => {
  const rejected = await requestAgentSwitch({
    serverUrl: "http://127.0.0.1:4096",
    sessionID: "ses_abc",
    agent: "build",
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, "http-error");
  assert.equal(rejected.status, 404);

  const crashed = await requestAgentSwitch({
    serverUrl: "http://127.0.0.1:4096",
    sessionID: "ses_abc",
    agent: "build",
    fetchImpl: async () => {
      throw new Error("connection refused");
    },
  });
  assert.equal(crashed.ok, false);
  assert.equal(crashed.reason, "request-failed");
  assert.match(String(crashed.error?.message), /connection refused/);
});

test("incomplete input never reaches the network", async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return { ok: true, status: 204 };
  };
  assert.equal((await requestAgentSwitch({ sessionID: "ses_abc", agent: "build", fetchImpl })).ok, false);
  assert.equal((await requestAgentSwitch({ serverUrl: "http://x", agent: "build", fetchImpl })).ok, false);
  assert.equal((await requestAgentSwitch({ serverUrl: "http://x", sessionID: "ses_abc", fetchImpl })).ok, false);
  assert.equal(called, false);
  assert.equal(AGENT_SWITCH_TIMEOUT_MS, 10000);
});

test("the bot package copy of the switch request is identical to the repository module", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-switch-copy-"));
  try {
    const dist = path.join(root, "dist");
    await mkdir(path.join(dist, "app", "services"), { recursive: true });
    const env = { ...process.env, OPENCODE_TELEGRAM_DIST: dist };
    // The fixture is incomplete on purpose: the patch fails closed on the first
    // missing upstream file, but the copies happen before that.
    spawnSync(process.execPath, ["scripts/patch-provider-features.mjs"], { cwd: REPO_ROOT, env, encoding: "utf8" });
    const copied = await readFile(path.join(dist, "app", "services", "agent-switch-request.js"), "utf8");
    const source = await readFile(path.join(REPO_ROOT, "scripts", "agent-switch-request.mjs"), "utf8");
    assert.equal(copied, source);

    const imported = await import(toFileUrl(path.join(dist, "app", "services", "agent-switch-request.js")).href);
    assert.equal(imported.buildAgentSwitchUrl("http://x/", "ses_1"), "http://x/api/session/ses_1/agent");
    const result = await imported.requestAgentSwitch({
      serverUrl: "http://x",
      sessionID: "ses_1",
      agent: "reviewer",
      fetchImpl: async () => ({ ok: true, status: 204 }),
    });
    assert.equal(result.ok, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
