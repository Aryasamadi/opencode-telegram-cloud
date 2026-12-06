#!/usr/bin/env node
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { applyCatalogToConfig } from "./model-catalog.mjs";

function usage() {
  console.error([
    "Usage:",
    "  node scripts/provider-manager.mjs add --id ID --name NAME --base-url URL --api-key KEY [--model-id ID]",
    "  node scripts/provider-manager.mjs remove --id ID",
    "  node scripts/provider-manager.mjs list",
    "",
    "If --model-id is omitted, the provider's OpenAI-compatible /models endpoint is queried.",
  ].join("\n"));
  process.exit(2);
}

function argsToOptions(args) {
  const options = {};
  for (let i = 0; i < args.length; i += 1) {
    const item = args[i];
    if (!item.startsWith("--") || !args[i + 1] || args[i + 1].startsWith("--")) usage();
    const key = item.slice(2);
    if (Object.hasOwn(options, key)) usage();
    options[key] = args[++i];
  }
  return options;
}

function required(options, key) {
  const value = options[key]?.trim();
  if (!value) throw new Error(`Missing required option --${key}`);
  return value;
}

function validateId(id) {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id)) {
    throw new Error("Provider ID must be 1–64 letters, numbers, dots, underscores, or hyphens.");
  }
}

export function configFile() {
  const home = process.env.HOME;
  if (!home) throw new Error("HOME is not set.");
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config");
  return process.env.OPENCODE_CONFIG_FILE || path.join(configHome, "opencode", "opencode.json");
}

export async function readConfig(file) {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw new Error("OpenCode config is unreadable or invalid JSON; refusing to overwrite it.");
  }
}

export async function writeConfig(file, config) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  await rename(temp, file);
}

export async function discoverModels(baseURL, apiKey) {
  let response;
  try {
    response = await fetch(`${baseURL.replace(/\/+$/, "")}/models`, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new Error("Could not reach provider /models. Supply --model-id or verify --base-url.");
  }
  if (!response.ok) throw new Error(`Provider /models returned HTTP ${response.status}. Supply --model-id if discovery is unsupported.`);
  let payload;
  try { payload = await response.json(); } catch {
    throw new Error("Provider /models did not return valid JSON. Supply --model-id.");
  }
  const items = Array.isArray(payload) ? payload : payload?.data ?? payload?.models;
  if (!Array.isArray(items)) throw new Error("Provider /models response contains no model list. Supply --model-id.");
  const ids = [...new Set(items.map((item) => typeof item === "string" ? item : item?.id ?? item?.name)
    .filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim()))];
  if (!ids.length) throw new Error("Provider /models returned no usable model IDs. Supply --model-id.");
  return ids;
}

/** Resolve an apiKey stored literally or as an OpenCode {env:NAME} reference. */
export function resolveApiKey(apiKey, env = process.env) {
  const value = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!value) return "";
  const reference = value.match(/^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/);
  return reference ? (env[reference[1]] ?? "").trim() : value;
}

async function addProvider(options) {
  const id = required(options, "id");
  const name = options.name?.trim() || id;
  const baseURL = required(options, "base-url").replace(/\/+$/, "");
  const apiKey = options["api-key"]?.trim() || process.env.AI_PROVIDER_API_KEY;
  if (!apiKey) throw new Error("Missing provider API key.");
  const explicitModel = options["model-id"]?.trim();
  const discoverAdditionalModels = options["discover-models"] === "true";
  validateId(id);
  let url;
  try { url = new URL(baseURL); } catch { throw new Error("--base-url must be an absolute HTTP(S) URL."); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("--base-url must use HTTP(S) and must not contain embedded credentials.");
  }
  let modelIDs;
  if (explicitModel && discoverAdditionalModels) {
    try {
      modelIDs = [...new Set([explicitModel, ...(await discoverModels(baseURL, apiKey))])];
    } catch (error) {
      process.stderr.write(`Warning: provider model discovery failed; registering only the specified model. ${error.message}\n`);
      modelIDs = [explicitModel];
    }
  } else {
    modelIDs = explicitModel ? [explicitModel] : await discoverModels(baseURL, apiKey);
  }
  const models = Object.fromEntries(modelIDs.map((modelID) => [modelID, { name: modelID }]));
  const file = configFile();
  const config = await readConfig(file);
  if (Object.hasOwn(config.provider ?? {}, id)) {
    throw new Error(`Provider "${id}" already exists. Remove it before adding it again.`);
  }
  config.$schema ??= "https://opencode.ai/config.json";
  config.provider ??= {};
  config.provider[id] = {
    npm: "@ai-sdk/openai-compatible",
    name,
    options: { baseURL, apiKey },
    models,
  };
  // Root-cause hook: every provider/model written here (and any already present)
  // immediately gets its models.dev capabilities, safe context/output limit, and
  // explicit reasoning variants, so providers added later via /addmodel behave
  // exactly like the ones fixed at workflow start. Best effort; never touches keys.
  try {
    const { applied, missed } = await applyCatalogToConfig(config, { allowFetch: true });
    if (applied.length) {
      process.stdout.write(
        `Applied models.dev capabilities/limits/variants to ${applied.length} model(s): ` +
          applied.map((a) => `${a.providerID}/${a.modelID}`).join(", ") + "\n",
      );
    }
    if (missed.length) {
      process.stdout.write(`${missed.length} model(s) not in models.dev keep OpenCode defaults.\n`);
    }
  } catch (error) {
    process.stderr.write(`Warning: models.dev capability sync failed (${error.message}); models keep OpenCode defaults.\n`);
  }
  await writeConfig(file, config);
  process.stdout.write(`Registered provider "${id}" with ${modelIDs.length} model(s). Open the model picker and tap Providers to refresh.\n`);
}

async function removeProvider(options) {
  const requested = required(options, "id");
  const normalized = (value) => value.toLocaleLowerCase("en").replace(/[^a-z0-9]/g, "");
  const requestedKey = normalized(requested);
  if (!requestedKey) throw new Error("Provider ID or name must contain letters or numbers.");

  const file = configFile();
  const config = await readConfig(file);
  const entries = Object.entries(config.provider ?? {});
  const matches = entries.filter(([providerId, provider]) =>
    normalized(providerId) === requestedKey ||
    normalized(typeof provider?.name === "string" ? provider.name : "") === requestedKey
  );

  if (matches.length === 0) {
    const available = entries.map(([providerId, provider]) =>
      provider?.name && provider.name !== providerId
        ? `${providerId} (${provider.name})`
        : providerId
    );
    process.stderr.write(
      `Provider "${requested}" was not found in the active OpenCode config.` +
      (available.length ? ` Available providers: ${available.join(", ")}` : " No custom providers are configured.") +
      "\n"
    );
    process.exitCode = 1;
    return;
  }
  if (matches.length > 1) {
    throw new Error(
      `"${requested}" matches multiple providers: ${matches.map(([providerId]) => providerId).join(", ")}. Use the exact provider ID.`
    );
  }

  const [providerId] = matches[0];
  delete config.provider[providerId];
  if (typeof config.model === "string" && config.model.startsWith(`${providerId}/`)) {
    delete config.model;
  }
  await writeConfig(file, config);
  process.stdout.write(`Removed provider "${providerId}" (matched "${requested}").\n`);
}

async function listProviders() {
  const config = await readConfig(configFile());
  const providers = config.provider ?? {};
  const entries = Object.entries(providers);
  if (!entries.length) {
    process.stdout.write("No custom providers are configured in opencode.json.\n");
    return;
  }
  for (const [id, provider] of entries) {
    const models = Object.keys(provider?.models ?? {});
    process.stdout.write(`${id} | ${provider?.name ?? id} | ${models.join(", ") || "no models"}\n`);
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const [command, ...rest] = process.argv.slice(2);
  if (!["add", "remove", "list"].includes(command)) usage();
  const options = argsToOptions(rest);
  if (command === "add") await addProvider(options);
  else if (command === "remove") await removeProvider(options);
  else await listProviders();
}
