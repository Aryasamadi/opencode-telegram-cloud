import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL as toFileUrl } from "node:url";

import { buildAgentModeDirective, parseAgentSwitchCommand, normalizeAgent } from "../scripts/agent-mode-directive.mjs";
import {
  checkAgentModeInstructions,
  extractManagedBlock,
  installAgentModeInstructions,
  mergeManagedBlock,
  resolveConfigDir,
} from "../scripts/configure-agent-mode-instructions.mjs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

test("the directive names the active agent and voids contradicting notices", () => {
  const directive = buildAgentModeDirective({ agent: "build" });
  assert.match(directive, /^\[agent-mode\]/);
  assert.match(directive, /Active agent for this turn: "build"/);
  assert.match(directive, /is stale and void when it contradicts the active agent/);
  assert.match(directive, /a notice that agrees with the active agent stays in force/);
  assert.match(directive, /never changes the active agent/);
});

test("the directive works for any agent, not only build and plan", () => {
  for (const agent of ["plan", "build", "reviewer", "deep-research", "team.reviewer"]) {
    const directive = buildAgentModeDirective({ agent });
    assert.match(directive, new RegExp(`Active agent for this turn: "${agent.replace(".", "\\.")}"`));
  }
});

test("the directive reports a switch and normalizes the agent id", () => {
  const directive = buildAgentModeDirective({ agent: "Build", previousAgent: "plan", switchedAt: "2026-11-04T09:51:28Z" });
  assert.match(directive, /Active agent for this turn: "build"/);
  assert.match(directive, /switched from "plan" to "build" at 2026-11-04T09:51:28Z/);
  assert.equal(normalizeAgent("  REVIEWER "), "reviewer");
  assert.equal(normalizeAgent(""), undefined);
  assert.equal(normalizeAgent(undefined), undefined);
});

test("no directive is produced without a known agent", () => {
  assert.equal(buildAgentModeDirective(), "");
  assert.equal(buildAgentModeDirective({ agent: "   " }), "");
  assert.equal(buildAgentModeDirective({ agent: 42 }), "");
});

test("the /agent command parses names, bot suffixes, and rejects anything else", () => {
  assert.deepEqual(parseAgentSwitchCommand("/agent"), { agent: undefined });
  assert.deepEqual(parseAgentSwitchCommand("/agent build"), { agent: "build" });
  assert.deepEqual(parseAgentSwitchCommand("/agent@newsbot PLAN"), { agent: "plan" });
  assert.deepEqual(parseAgentSwitchCommand("/agent reviewer "), { agent: "reviewer" });
  assert.equal(parseAgentSwitchCommand("/agents build"), null);
  assert.equal(parseAgentSwitchCommand("please switch to build"), null);
  assert.equal(parseAgentSwitchCommand(undefined), null);
});

test("the managed instruction is installed, preserved, and idempotent", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-mode-home-"));
  try {
    const env = { ...process.env, XDG_CONFIG_HOME: path.join(home, ".config") };
    assert.equal(resolveConfigDir(env), path.join(home, ".config", "opencode"));

    const first = await installAgentModeInstructions(env);
    assert.equal(first.created, true);
    assert.equal(first.changed, true);
    const content = await readFile(first.path, "utf8");
    assert.match(content, /opencode-telegram-cloud:agent-mode:start/);
    assert.match(content, /`\[agent-mode\]` block at the start of the message/);
    assert.match(content, /plan agent still apply/);
    assert.equal((await checkAgentModeInstructions(env)).ok, true);

    // A second run must not change anything.
    const second = await installAgentModeInstructions(env);
    assert.equal(second.changed, false);
    assert.equal(await readFile(first.path, "utf8"), content);

    // User content next to the managed block must survive.
    const userFile = path.join(home, ".config", "opencode", "AGENTS.md");
    await writeFile(userFile, `# My own rules\n\n- Always run the tests.\n\n${extractManagedBlock(content)}\n\n- And keep this line.\n`);
    const third = await installAgentModeInstructions(env);
    assert.equal(third.changed, false);
    const merged = await readFile(userFile, "utf8");
    assert.match(merged, /- Always run the tests\./);
    assert.match(merged, /- And keep this line\./);
    assert.match(merged, /opencode-telegram-cloud:agent-mode:start/);

    // An outdated managed block is replaced, not duplicated.
    const staleBlock = [
      "<!-- opencode-telegram-cloud:agent-mode:start -->",
      "stale content",
      "<!-- opencode-telegram-cloud:agent-mode:end -->",
    ].join("\n");
    await writeFile(userFile, `# Rules\n\n${staleBlock}\n`);
    const fourth = await installAgentModeInstructions(env);
    assert.equal(fourth.changed, true);
    const fixed = await readFile(userFile, "utf8");
    assert.match(fixed, /# Rules/);
    assert.doesNotMatch(fixed, /stale content/);
    assert.equal(fixed.match(/opencode-telegram-cloud:agent-mode:start/g).length, 1);
    assert.equal((await checkAgentModeInstructions(env)).ok, true);

    // A missing file fails the check instead of silently passing.
    await rm(userFile);
    assert.equal((await checkAgentModeInstructions(env)).ok, false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the instruction installer --check fails when the rule is missing", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agent-mode-check-"));
  try {
    const env = { ...process.env, XDG_CONFIG_HOME: path.join(home, ".config"), OPENCODE_CONFIG_DIR: path.join(home, ".config", "opencode") };
    const result = spawnSync(process.execPath, ["scripts/configure-agent-mode-instructions.mjs", "--check"], {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /managed agent-mode rule is missing/);

    const install = spawnSync(process.execPath, ["scripts/configure-agent-mode-instructions.mjs"], {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8",
    });
    assert.equal(install.status, 0, install.stderr);

    const check = spawnSync(process.execPath, ["scripts/configure-agent-mode-instructions.mjs", "--check"], {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8",
    });
    assert.equal(check.status, 0, check.stderr);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the bot package copy of the directive is identical to the repository module", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-mode-copy-"));
  try {
    const dist = path.join(root, "dist");
    await mkdir(path.join(dist, "app", "services"), { recursive: true });
    // Minimal fixture: the patch script only needs the directory to exist for
    // the directive copy; every upstream file it patches is optional here.
    const env = { ...process.env, OPENCODE_TELEGRAM_DIST: dist };
    const result = spawnSync(process.execPath, ["scripts/patch-provider-features.mjs"], { cwd: REPO_ROOT, env, encoding: "utf8" });
    // The fixture is incomplete on purpose: the patch fails closed on the first
    // missing upstream file, but the directive copy happens before that.
    const copied = await readFile(path.join(dist, "app", "services", "agent-mode-directive.js"), "utf8");
    const source = await readFile(path.join(REPO_ROOT, "scripts", "agent-mode-directive.mjs"), "utf8");
    assert.equal(copied, source);
    assert.ok(result.status !== 0, "the incomplete fixture must fail closed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the copied directive module is importable and produces the same directive", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-mode-import-"));
  try {
    const dist = path.join(root, "dist");
    await mkdir(path.join(dist, "app", "services"), { recursive: true });
    const env = { ...process.env, OPENCODE_TELEGRAM_DIST: dist };
    spawnSync(process.execPath, ["scripts/patch-provider-features.mjs"], { cwd: REPO_ROOT, env, encoding: "utf8" });
    const copiedPath = path.join(dist, "app", "services", "agent-mode-directive.js");
    const copied = await import(toFileUrl(copiedPath).href);
    assert.equal(copied.buildAgentModeDirective({ agent: "build" }), buildAgentModeDirective({ agent: "build" }));
    assert.deepEqual(copied.parseAgentSwitchCommand("/agent build"), { agent: "build" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
