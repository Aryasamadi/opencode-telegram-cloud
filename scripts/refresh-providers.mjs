#!/usr/bin/env node
// Refresh every configured OpenAI-compatible provider's model list from its live
// /models endpoint. Models already in the config keep all their settings
// (capabilities, safe limits, explicit variants, display name); newly discovered
// models are added as plain {name} entries and models no longer served are
// removed. Capabilities/limits/variants for all models are then reconciled with
// the models.dev catalog (the same hook used by every other config writer).
// Secrets are resolved only in memory and never printed or rewritten.
import { applyCatalogToConfig } from "./model-catalog.mjs";
import { configFile, discoverModels, readConfig, resolveApiKey, writeConfig } from "./provider-manager.mjs";

export function usage() {
  return [
    "Usage: node scripts/refresh-providers.mjs [options]",
    "",
    "Options:",
    "  --config <path>   OpenCode config file (default: OPENCODE_CONFIG_FILE or XDG path)",
    "  --id ID           refresh only this provider id (repeatable)",
    "  --dry-run         print the planned changes without writing the config",
    "  --help            show this help",
  ].join("\n");
}

export function parseArgs(argv) {
  const options = { config: null, ids: [], dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help") { options.help = true; continue; }
    if (arg === "--dry-run") { options.dryRun = true; continue; }
    if (arg === "--id") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error("Missing value for --id");
      options.ids.push(value);
      continue;
    }
    if (arg === "--config") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error("Missing value for --config");
      options.config = value;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

/** Merge discovered ids into a provider's models, preserving existing entries. */
export function reconcileModels(existing, discoveredIDs) {
  const models = { ...(existing ?? {}) };
  const discovered = new Set(discoveredIDs);
  const added = [];
  const removed = [];
  for (const id of Object.keys(models)) {
    if (!discovered.has(id)) {
      delete models[id];
      removed.push(id);
    }
  }
  for (const id of discovered) {
    if (!Object.hasOwn(models, id)) {
      models[id] = { name: id };
      added.push(id);
    }
  }
  return { models, added, removed };
}

async function refreshOne(id, provider) {
  const baseURL = typeof provider?.options?.baseURL === "string" ? provider.options.baseURL.trim() : "";
  if (!baseURL) throw new Error("provider has no baseURL");
  const apiKey = resolveApiKey(provider.options.apiKey);
  if (!apiKey) throw new Error("provider has no API key (or its {env:...} reference is unset)");
  return discoverModels(baseURL, apiKey);
}

export async function refreshProviders({ config = null, ids = [], dryRun = false } = {}, env = process.env) {
  const file = config ?? configFile(env);
  const cfg = await readConfig(file);
  const providers = cfg.provider ?? {};
  const requested = ids.length ? new Set(ids) : null;
  const entries = Object.entries(providers).filter(([id]) => !requested || requested.has(id));
  if (!entries.length) {
    return { file, refreshed: [], failed: [], changed: false, missing: requested ? [...requested].filter((id) => !Object.hasOwn(providers, id)) : [], dryRun };
  }

  const refreshed = [];
  const failed = [];
  let changed = false;
  for (const [id, provider] of entries) {
    try {
      const discovered = await refreshOne(id, provider);
      const existing = provider?.models ?? {};
      const { models, added, removed } = reconcileModels(existing, discovered);
      if (added.length || removed.length) {
        changed = true;
        provider.models = models;
      }
      refreshed.push({ id, discovered: discovered.length, added, removed });
    } catch (error) {
      // A single unreachable/unauthenticated provider must not block the others.
      failed.push({ id, reason: error.message });
    }
  }

  if (changed && !dryRun) {
    // Root-cause hook: newly added models get capabilities, safe limits, and
    // explicit reasoning variants immediately, just like every other config write.
    try {
      await applyCatalogToConfig(cfg, { allowFetch: true });
    } catch (error) {
      process.stderr.write(`Warning: models.dev capability sync failed (${error.message}); models keep OpenCode defaults.\n`);
    }
    await writeConfig(file, cfg);
  }
  return { file, refreshed, failed, changed, missing: [], dryRun };
}

export function formatResult(result) {
  const lines = [];
  for (const item of result.refreshed) {
    lines.push(`${item.id}: ${item.discovered} model(s), +${item.added.length} added, -${item.removed.length} removed`);
    if (item.added.length) lines.push(`  added: ${item.added.join(", ")}`);
    if (item.removed.length) lines.push(`  removed: ${item.removed.join(", ")}`);
  }
  for (const item of result.failed) lines.push(`${item.id}: refresh failed (${item.reason}); left unchanged`);
  if (result.missing.length) lines.push(`not configured: ${result.missing.join(", ")}`);
  if (!result.changed) lines.push(result.failed.length ? "No changes written." : "All providers already up to date.");
  else lines.push(result.dryRun ? "Dry run: config not written." : "Config updated.");
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(usage() + "\n");
    } else {
      const result = await refreshProviders({ config: options.config, ids: options.ids, dryRun: options.dryRun });
      process.stdout.write(formatResult(result) + "\n");
      if (!result.refreshed.length && result.failed.length) process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
