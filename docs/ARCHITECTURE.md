# Architecture

## One job, one temporary machine

A manual `workflow_dispatch` starts one GitHub-hosted Ubuntu job. It restores
the encrypted checkpoint, installs the current published OpenCode CLI and
Telegram npm package, optionally configures a custom model provider, starts
OpenCode V2 on loopback, and launches the bot.

The server password is generated randomly for each job and passed to both
processes as an environment variable. It is not stored in the repository or
checkpoint.

## Custom provider configuration

When the optional provider secrets are supplied, the setup helper merges the
provider into the persistent `~/.config/opencode/opencode.json` after restoring
the encrypted checkpoint. Existing settings and provider entries are retained.
If `AI_MODEL_ID` is omitted, the helper queries the provider's OpenAI-compatible
`/models` endpoint and registers the returned IDs. The API key is represented
as `{env:AI_PROVIDER_API_KEY}`; the key itself is never written to the config.

The config directory is already part of the encrypted checkpoint. On the next
runner, the provider config is restored before OpenCode starts. The upstream
Telegram bot's existing `/models` → `Providers` menu reads this catalog
directly; this controller does not create a parallel picker.

## Telegram command adapter

The runtime adapter patches the installed published package after `npm install`.
It adds the exact four-quoted-argument form
`/addmodel "Provider Name" "https://example.com/v1" "model-name" "API_KEY"`.
The provider ID is generated from the provider name, and duplicate generated
IDs are rejected rather than silently replacing an existing provider.

CI downloads the actual latest npm tarball, applies the patch, and syntax-checks
the patched distribution. The adapter fails closed if the upstream compiled
command-router anchors change. It also replaces `/opencode_start` and
`/opencode_stop` with a notice: GitHub Actions owns this runner's OpenCode
server and its per-run random password, so Telegram commands must not restart
or stop that process.
## Dynamic provider manager

`scripts/provider-manager.mjs` provides the persistence layer for adding,
listing, and removing multiple OpenAI-compatible providers. It merges provider
entries into the existing OpenCode config and can discover model IDs through
the provider's `/models` endpoint when an explicit model ID is not supplied.
It does not create a second Telegram model menu: the upstream `/models`
provider picker remains the intended UI.

`scripts/refresh-providers.mjs` is the automatic refresh step run at every
workflow start (after checkpoint restore and optional-provider setup). It calls
`/models` for each configured provider and merges the result into the existing
model maps: new IDs are added as plain `{name}` entries, retired IDs are
removed, and every surviving entry keeps its custom settings. The models.dev
capability hook is then applied to the whole config. A failed provider is
reported and skipped without aborting the others; `--dry-run` previews changes,
`--id` limits the refresh to one provider, and API keys are resolved in memory
without ever being printed or rewritten.

For providers added dynamically, the API key is stored in the local OpenCode
config with file permissions restricted to the runner account. This is
necessary to support multiple independent provider credentials. The config
directory is included in the AES-256-GCM checkpoint, so the copy committed to
the public repository is encrypted ciphertext, not plaintext config. The
Telegram command adapter that invokes this manager is a separate integration
step; the manager CLI alone does not register a Telegram command.

## Model capability reconciliation and overflow recovery

OpenCode 2.4.5 derives a model's reasoning variants and limits from its
models.dev entry only when the provider id matches, and its NVIDIA protocol
special-cases `minimax*`/`glm*` into a thinking toggle; everything else falls
back to `variants=[low,medium,high]` and `limit={context:200000,output:32000}`.
Separately, its token estimate (`chars/4`) under-counts Persian text ~2× and,
for models whose output limit equals the context limit, `outputLimit()` asks for
the whole window — so long sessions hit HTTP 400
`{"message":"Invalid request","details":{"type":"context_length",...}}`, which
OpenCode's phrase-based overflow detector does not recognize, killing the
session without auto-compaction.

Three generic layers fix this for every provider, model, and session:

- `scripts/configure-model-capabilities.mjs` (pre-start) resolves each
  configured provider/model against the committed gzipped models.dev snapshot
  (`data/models-dev.snapshot.json.gz`; refresh with `--refresh-snapshot`,
  falling back to a live fetch) and merges `capabilities.reasoning` and a safe
  `limit` into `opencode.json` (atomic 0600 write; keys are never printed).
- `scripts/reconcile-reasoning-variants.mjs` (post-start) diffs the live
  `GET /api/model` against the catalog for every model, writes missing effort
  variants as explicit `variants: { id: { reasoningEffort: id } }` (V1 object
  map, as the config schema requires), reloads via
  `POST /api/location/reload`, and verifies the result.
- The bot patch (`scripts/patch-provider-features.mjs`) installs
  `app/services/overflow-recovery-service.js` in the installed dist: on a
  session error whose shape indicates context overflow (for any provider),
  it compacts the session and resends the last user prompt once, so the run
  continues instead of dying. The variant menu also says plainly when a model
  has no reasoning variants.

### Future providers and models (root-cause coverage)

The fix is generic, so models and providers added later are covered without any
per-model work:

- `applyCatalogToConfig` (`scripts/model-catalog.mjs`) is called by every path
  that writes models into `opencode.json`: `scripts/configure-provider.mjs`
  (secret-based setup), `scripts/provider-manager.mjs add` (the `/addmodel`
  Telegram command), and `scripts/configure-model-capabilities.mjs` (workflow
  startup). Each write immediately gains `capabilities.reasoning`, a safe
  `limit`, and explicit `variants` for every model the models.dev snapshot
  knows — including models of providers that did not exist when the workflow
  was written.
- The patched bot additionally spawns `scripts/reconcile-reasoning-variants.mjs`
  after each successful `/reload` (`app/services/variant-reconcile-hook.js`,
  a no-op when the bot does not run from a repo checkout), reconciling the live
  `/api/model` list with the catalog for all providers at once.
- Models absent from models.dev keep OpenCode's defaults and are backstopped by
  the runtime overflow recovery above.

## Agent mode: making a switch take effect

OpenCode announces an agent-mode change as a **synthetic conversation
message** — the same shape a user can type. The notice is therefore
indistinguishable from user text, and it stays in the session history
forever. After a real switch from `plan` to `build`, the old "You are in Plan
mode" notice is still in the transcript, and it keeps winning: the model may
read the genuine "no longer in Plan mode" notice as a prompt injection, keep
obeying the stale one, and the switch appears to do nothing. The server-side
state is correct the whole time (`session_v2.agent`, `agent-switched` events,
and the `agent` field of every later assistant message all say `build`), so
the failure is purely in what the model is told.

Three generic pieces fix this for every provider, model, and agent:

- `scripts/agent-mode-directive.mjs` is the single source of truth. It
  renders an `[agent-mode]` block that names the agent that owns the turn and
  declares contradicting mode notices stale, while a notice that agrees with
  the active agent stays in force. The block is agent-agnostic: it names
  whichever agent is active (`build`, `plan`, or any custom agent), so no
  model-specific or provider-specific logic is involved.
- `scripts/configure-agent-mode-instructions.mjs` installs a managed rule into
  the global OpenCode instruction file (`~/.config/opencode/AGENTS.md`).
  That file is the one channel OpenCode treats as privileged: it is part of
  the system prompt, it is invisible in the conversation, and OpenCode
  re-reads it before the next model request. The rule makes the per-message
  block authoritative and states that conversation text never changes the
  active agent. The merge is idempotent, preserves user content, and writes
  the file atomically with `0600` permissions; `--check` fails when the rule
  is missing or outdated.
- The bot patch (`scripts/patch-provider-features.mjs`) copies the directive
  module verbatim into the installed package as
  `app/services/agent-mode-directive.js`, prepends the directive to every
  prompt (direct, queued, handed over, and the overflow-recovery resend),
  switches the session agent server-side through the new
  `app/services/agent-switch-service.js`, and adds a `/agent <name>` command
  so the agent can also be switched from a plain chat message instead of only
  through the inline picker.

The upstream V2 facade does not expose `session.switchAgent`, so the switch
uses OpenCode's public endpoint `POST /api/session/{id}/agent` directly, with
the server's Basic credentials. That request lives in
`scripts/agent-switch-request.mjs` (copied verbatim as
`app/services/agent-switch-request.js`) as a dependency-free function with an
injectable `fetch`, so it is unit-tested in this repository and never throws:
a refused switch keeps the agent locally and the next prompt carries it as
well.

The public V2 API has no `system` field on `POST /api/session/{id}/prompt`
(the request body is `additionalProperties: false`), so a directive cannot be
injected as a separate privileged field; the bot's V2 facade prepends
`params.system` to the message text, which places the block at the very
start of the message. The `@opencode/cli` binary is compiled and cannot be
patched, which is why the fix lives in the bot layer plus the global
instruction file.

End-to-end verification against a real OpenCode 2.4.5 server (isolated data
directory) reproduced the bug and confirmed the fix:

| scenario | reply | agent |
| --- | --- | --- |
| switch to `build`, prompt **without** the directive | `PLAN` | `build` |
| switch to `build`, prompt **with** the directive | `BUILD` | `build` |

The stale plan-mode notice was present in the transcript in both runs.

## Persistence boundary

The checkpoint preserves:

- OpenCode user data under `~/.local/share/opencode` (including its SQLite
  database and session records)
- OpenCode configuration under `~/.config/opencode`, excluding the ephemeral
  `service.json` file (it can contain a stale runner PID/password)
- OpenCode model-selection metadata under `~/.local/state/opencode/model.json`
- Telegram bot settings, including its current project/session selection
- User workspaces under `~/projects`

The bot's own `.env`, logs, process IDs, and temporary runtime files are not
archived. GitHub Actions Secrets inject credentials only into the relevant
steps. The archive is encrypted before it is written into the checked-out
repository.

## Continuity

Restoring the same OpenCode database and bot settings allows the bot to
reconnect to the existing session instead of creating a new session and
re-injecting an exported transcript. OpenCode may still include relevant prior
messages in normal model requests and may compact context; session recovery
does not remove ordinary model context/token use.

Project files under `/home/runner/projects` are included in the snapshot.
The workflow's own GitHub checkout directory is refreshed by checkout rather
than restored as a user workspace; uncommitted edits made there are not part of
the checkpoint. A session can still exist in the OpenCode database even when
its corresponding external workspace files are absent.

## Deliberate limits

The bot runs for at most 355 minutes (5 hours 55 minutes); the enclosing job
timeout is 360 minutes (6 hours) to leave a shutdown/checkpoint window. The
workflow is manual-only and does not chain jobs indefinitely or promise
continuous Telegram polling between jobs. The upstream bot starts polling
with pending updates dropped, so messages sent during an offline gap may not
be delivered to the next run.

The encrypted checkpoint is limited to 95 MiB. A larger snapshot fails closed;
it is not split or partially uploaded.
