# OpenCode Telegram Cloud

A GitHub Actions launcher for the **official** OpenCode CLI and the published
`@grinev/opencode-telegram-bot` npm package. This repository keeps the upstream Telegram bot package intact in the repository. At runner startup, a small version-checked adapter patches the installed package's compiled command router to add the provider command; it does not maintain a fork or modify upstream source files.

## What it does

- Installs the latest published npm releases of `@opencode/cli` and
  `@grinev/opencode-telegram-bot` independently on each run.
- Starts an OpenCode V2 server bound to `127.0.0.1` and the Telegram bot on
  the same GitHub-hosted Ubuntu runner. The adapter also prevents the bot's
`/opencode_start` and `/opencode_stop` commands from overriding the workflow's
server lifecycle.
- Optionally configures your own OpenAI-compatible provider from GitHub
  Actions Secrets; its API key is never written to the repository.
- Restores the OpenCode session database, Telegram's selected session/project,
  OpenCode model-selection metadata, custom providers, and checkpointed
  workspace files.
- While the bot is running, creates an authenticated AES-256-GCM encrypted checkpoint every two minutes; it also checkpoints on shutdown and commits only the encrypted file at `.state/agent-state.v1.enc`.
- Uses SQLite's online backup API for a consistent live database snapshot, rather than copying an actively written database file.
- Fixes reasoning variants and context limits for **every** provider and model:
  writes models.dev capabilities plus a safe context/output limit into
  `opencode.json` before startup, reconciles dropped effort variants against the
  live server after startup, and makes the bot auto-compact + retry a session
  when a provider rejects an oversized context.
- Makes an agent switch actually take effect for **every** agent: every prompt
  states the active agent in an `[agent-mode]` block, a managed rule in the
  global OpenCode instruction file makes that block authoritative, and the
  session agent is switched server-side as soon as you pick a new agent
  (`/agent <name>` or the inline picker).

## Required GitHub Actions secrets

Open **Settings → Secrets and variables → Actions → New repository secret**.

| Name | Value |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Token from @BotFather |
| `TELEGRAM_ALLOWED_USER_ID` | Your numeric Telegram user ID |
| `STATE_ENCRYPTION_KEY` | A stable random secret (at least 32 characters); generate with `openssl rand -hex 32` |

Do not put either value in a file, commit, issue, or chat message.

## Add your own AI provider (recommended)

You can use any provider that offers an OpenAI-compatible
`/v1/chat/completions` API. Add these repository secrets:

| Secret name | What to enter |
| --- | --- |
| `AI_PROVIDER_ID` | Short unique ID, e.g. `myprovider` |
| `AI_PROVIDER_NAME` | Display name, e.g. `My Provider` |
| `AI_BASE_URL` | API base URL, usually ending in `/v1` |
| `AI_PROVIDER_API_KEY` | Your provider API key |
| `AI_MODEL_ID` | Exact model ID required by that provider |
| `AI_MODEL_NAME` | Friendly model name |

The three required values are `AI_PROVIDER_ID`, `AI_BASE_URL`, and
`AI_PROVIDER_API_KEY`. `AI_MODEL_ID` is optional: when omitted, the setup
queries the provider's OpenAI-compatible `/models` endpoint and registers the
returned model IDs. If the endpoint cannot return a usable model list, provide
`AI_MODEL_ID`. The two display-name values are optional.

The provider is merged into the persistent `~/.config/opencode/opencode.json`
after the encrypted checkpoint is restored. Existing OpenCode settings and
other providers are preserved. The API key itself is never written to the
config; it is referenced as `{env:AI_PROVIDER_API_KEY}` and supplied only to
the OpenCode server process. The config is included in the encrypted
checkpoint, so the provider remains available on later runner sessions.

At every workflow start, after the checkpoint is restored and the optional
provider is configured, `scripts/refresh-providers.mjs` re-queries the OpenAI-compatible
`/models` endpoint of **every** configured provider. Newly released models are
added, retired models are removed, and existing models keep their settings
(capabilities, safe limits, and reasoning variants are re-applied from the
models.dev catalog). A provider that is temporarily unreachable is reported and
left unchanged; it never blocks the other providers. No API key is printed or
rewritten. Use `node scripts/refresh-providers.mjs --dry-run` to preview the
changes, or `--id <provider-id>` to refresh just one provider.

After registration, send `/reload`, then use the upstream bot's existing
`/models` → `Providers` menu. No parallel model picker or custom provider
menu is added. The Cloud adapter also blocks `/opencode_start` and
`/opencode_stop`: GitHub Actions owns the server process and its per-run
password. End the workflow normally to shut down the server.

This setup helper targets OpenAI-compatible `/models` discovery and Chat
Completions-compatible providers. Providers that require Anthropic Messages,
OpenAI Responses, custom headers, or a special SDK adapter need a
provider-specific configuration instead. OpenCode supports 75+ providers and custom endpoints; see
https://opencode.ai/docs/providers/.

## Reasoning variants and context limits (all providers, all models)

OpenCode 2.4.5 builds each model's reasoning variants from its models.dev
catalog entry under the *same* provider id, and special-cases some NVIDIA
models (e.g. `minimax*`, `glm*`) down to a plain thinking toggle — so effort
levels like `low`/`high`/`max` disappeared. Custom providers whose models are
not in the catalog under their own provider id also fell back to the default
`{context: 200000, output: 32000}` limit, losing the model's real context
window. On top of that, OpenCode estimates tokens as `chars/4`, which
under-counts Persian text roughly 2×, and for models whose output limit equals
the context limit it requests the whole window for output — any underestimate
then became an HTTP 400 `"Invalid request"` (`details.type=context_length`)
that permanently killed the session, because OpenCode's overflow detection only
matches a fixed list of error phrases.

This repository fixes all three generically, in three layers:

1. **Before server start** — `scripts/configure-model-capabilities.mjs`
   resolves every configured provider/model against the committed models.dev
   snapshot (`data/models-dev.snapshot.json.gz`, refreshed with
   `--refresh-snapshot`) and writes `capabilities.reasoning` plus a safe
   `limit` (real context minus a 15 % reserve, output capped at
   `min(real, 32768, 12 % of context)`) into `opencode.json`. Idempotent,
   atomic 0600 write, never prints API keys.
2. **After server start** — `scripts/reconcile-reasoning-variants.mjs` compares
   the live `GET /api/model` list with the catalog for every model, writes any
   missing effort variants as explicit `variants: { id: { reasoningEffort: id } }`,
   fixes limits that are smaller than the model's real window, reloads the
   config (`POST /api/location/reload`) and re-verifies.
3. **At runtime** — the bot patch in `scripts/patch-provider-features.mjs`
   recognizes overflow-shaped session errors (any provider: `details.type` /
   `limit`+`actual`, or overflow phrasing in the message), compacts the session
   (`session.compact`) and resends the last user prompt exactly once, so a
   session survives even a provider that reports the overflow unusually.

This also covers **future** providers and models, not just the ones present at
startup: every path that writes models into `opencode.json` —
`scripts/configure-provider.mjs` (secrets-based setup), `scripts/provider-manager.mjs`
(the `/addmodel` Telegram command) — now applies the same models.dev
capabilities, safe limits, and explicit reasoning variants to the whole config
in the same write (`applyCatalogToConfig` in `scripts/model-catalog.mjs`), so a
provider added later behaves exactly like one fixed at workflow start. In
addition, the patched bot runs `scripts/reconcile-reasoning-variants.mjs`
after every successful `/reload` when it runs from a repository checkout, so
manual config edits are reconciled against the live server immediately. Models
that models.dev does not know keep OpenCode's defaults and are protected by the
runtime overflow recovery (layer 3).

## Agent mode: switching agents actually takes effect

Switching the agent in Telegram appeared to do nothing: the session was really
on `build` (OpenCode's own `agent-switched` event, `session_v2.agent`, and the
`agent` field of every later assistant message all said `build`), yet the
model kept behaving like it was still in plan mode.

The reason is how OpenCode announces a mode change: as a **synthetic
conversation message**, the same shape a user can type. The notice is
therefore indistinguishable from user text and it stays in the transcript
forever. After a real switch from `plan` to `build`, the old "You are in Plan
mode" notice is still there, and it keeps winning — the model can read the
genuine "no longer in Plan mode" notice as a prompt injection and keep
obeying the stale one. The server-side state was never the problem.

This repository fixes it generically for every provider, model, and agent:

1. **Per turn** — `scripts/agent-mode-directive.mjs` renders an `[agent-mode]`
   block that names the agent that owns the turn. The patched bot prepends it
   to every prompt (direct, queued, handed over, and the overflow-recovery
   resend). The block names whichever agent is active, so it works for
   `build`, `plan`, and every custom agent a project defines.
2. **Privileged channel** — `scripts/configure-agent-mode-instructions.mjs`
   installs a managed rule into the global OpenCode instruction file
   (`~/.config/opencode/AGENTS.md`). That file is part of the system prompt,
   is invisible in the conversation, and is re-read before the next model
   request, so it is the one place where the block can be declared
   authoritative. The merge is idempotent, keeps your own content, and
   `--check` fails when the rule is missing or outdated. The workflow runs
   it before starting OpenCode.
3. **Immediate switch** — the patch also switches the session agent
   server-side (`app/services/agent-switch-service.js`) when the agent is
   changed, and adds a `/agent <name>` command so the agent can be switched
   by typing, not only through the inline picker.

Verified end to end against a real OpenCode 2.4.5 server: with the stale
plan-mode notice still in the transcript, a prompt **without** the directive
made the model answer `PLAN`, while a prompt **with** it made the model
answer `BUILD` — with `agent=build` on the reply in both cases.

## Add a provider from Telegram

While the workflow is running, send the bot this command in its authorized
private chat:

```text
/addmodel "Provider Name" "https://example.com/v1" "model-name" "API_KEY"
```

All four quoted values are required. The provider ID is generated
automatically from the provider name, so use a distinct name for each provider.
The bot attempts to delete the submitted Telegram message before processing
it; if deletion fails, it aborts without registering the provider. The key
therefore briefly passes through Telegram before deletion, then is passed to
the provider manager through a process environment variable. The OpenCode
config stores it in the runner with owner-only file permissions, and the
checkpoint committed to GitHub contains ciphertext only. Use this command
only in the bot's authorized private chat, never in a group or channel.

After a successful registration, send `/reload`, then use the existing
`/models` → `Providers` menu to choose a model. No replacement model picker
is added. Dynamic provider registration currently targets OpenAI-compatible
Chat Completions endpoints. Providers with other protocols or custom auth
requirements need a provider-specific adapter.

## Optional OpenCode-hosted provider

If you want to use OpenCode-hosted models instead, set
`OPENCODE_API_KEY` as a repository secret and authenticate for the relevant
OpenCode service. OpenCode's software is open source, but hosted inference has
separate account, model, and usage limits. OpenCode Go is optional and paid;
it is not required when you supply your own provider.

## Run it

1. Add the required Telegram secrets and `STATE_ENCRYPTION_KEY`.
2. Add the four required custom-provider secrets if you want your own model.
3. Open **Actions → OpenCode Telegram Cloud → Run workflow**.
4. Select the `main` branch and start the workflow.
5. While the job is running, open your Telegram bot and send it commands or
   prompts. Use `/open` to browse `/home/runner/projects` and select a project.
6. When the job ends, the workflow saves the encrypted checkpoint. To resume,
   manually start the workflow again from **Actions → Run workflow**.

## Runtime boundaries

This is an **on-demand coding session**, not a 24/7 Telegram hosting service.
The workflow is manual-only and deliberately does not self-trigger an endless
chain of runner jobs. The bot runs for up to 5 hours 55 minutes; the job timeout
is 6 hours to leave a short shutdown/checkpoint window. Each run uses a fresh
hosted runner, and a gap between runs is possible.

The upstream bot currently starts long polling with
`drop_pending_updates: true`. Consequently, Telegram messages sent while no
runner is active may be discarded when the next run starts. The bot receives
messages live while the workflow is running.

## What persists, and what does not

The OpenCode database is restored in place, preserving session IDs and
messages. Before saving and after restoring, the workflow runs SQLite's
`PRAGMA integrity_check` and aborts if the database is corrupt. The Telegram bot's settings file preserves its current project and
session selection. During each periodic checkpoint, the live SQLite database is captured with SQLite's online `.backup` operation; its database and WAL files are not copied independently. The OpenCode model-selection metadata file under
`~/.local/state/opencode` is also checkpointed.

Each encrypted checkpoint contains a small recovery manifest (creation time,
selected session/project, included paths, and database path). The workflow
retains the immediately previous encrypted checkpoint alongside the current
one. On startup it authenticates and validates the current archive and its
SQLite database before extraction; if that candidate is invalid, it tries the
previous known-good checkpoint. If neither is valid, startup fails instead
of silently starting empty.

OpenCode V2 can recover supported interrupted executions, but this is not an
exactly-once guarantee. External tool side effects may have happened before a
runner stopped and may be repeated on recovery. Process-local permission or
question prompts and background shell process ownership are not guaranteed to
survive a new runner; check their status before repeating any consequential
action. The selected project worktree is included in the encrypted workspace snapshot,
even when it lives under `/home/runner/work/...`; it is no longer silently
excluded by a broad `work` directory exclusion. If the selected project is
`/home/runner` itself, the controller checkout remains excluded so an older
snapshot cannot overwrite newer workflow or persistence code on the next run. The new checkpoint
diagnostics report whether the OpenCode database and selected Telegram session
were found before saving and after restoring. Saving is stopped if settings
claim a current session but the database is absent. Startup also fails closed
when the checkpoint is missing, rather than silently starting with empty
history. For a deliberate first-ever setup only, set the repository Actions
variable `STATE_ALLOW_EMPTY_CHECKPOINT=true`, run once, confirm that the
checkpoint was committed, and then remove that variable. The variable should
not remain enabled for normal operation.

This prevents the workflow from rebuilding a session by injecting a copied
transcript into a brand-new session. It does **not** mean future model calls use
zero context or zero tokens: OpenCode still supplies relevant session context
to the model as part of normal inference and may compact it according to its
own rules.

The encrypted state file is capped at 95 MiB to stay below GitHub's per-file
limit. If your database or projects exceed that, the save step fails rather
than silently uploading a partial checkpoint. Git history also retains old
encrypted versions, so repeated large checkpoints can grow repository size.

## Security notes

- The repository is public; the checkpoint file is ciphertext only.
- The checkpoint key is the independent `STATE_ENCRYPTION_KEY` secret; it is
  never derived from the Telegram bot token. Scrypt derives the AES-256-GCM key,
  and authenticated integrity checking rejects incorrect keys or tampering.
- For a one-time migration from an older checkpoint encrypted with the previous
  bot token, temporarily add `STATE_DECRYPTION_KEY` with that old token as its
  value. Keep `STATE_ENCRYPTION_KEY` set to a new independent random secret.
  Run the workflow once and confirm the checkpoint-save step succeeds; it will
  re-encrypt the restored state with `STATE_ENCRYPTION_KEY`. Then delete
  `STATE_DECRYPTION_KEY` from repository secrets. Future restores automatically
  use `STATE_ENCRYPTION_KEY`, and Telegram bot token rotations no longer affect
  checkpoint recovery. Never paste either secret into chat or commit it.
- GitHub's temporary `GITHUB_TOKEN` receives only `contents: write` for this
  repository so the workflow can commit the encrypted checkpoint.
- The OpenCode server listens only on loopback. A fresh random server password
  is generated for each run and is not checkpointed.
- The workflow only runs on manual dispatch; it does not execute code from
  pull requests or arbitrary public events.

## Upstream projects

- Telegram client: https://github.com/grinev/opencode-telegram-bot
- npm package: https://www.npmjs.com/package/@grinev/opencode-telegram-bot
- OpenCode CLI: https://github.com/anomalyco/opencode
- OpenCode docs: https://opencode.ai/docs/
