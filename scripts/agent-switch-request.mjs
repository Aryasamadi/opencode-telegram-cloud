/**
 * The server-side agent switch request, as a dependency-free module.
 *
 * Why this file exists
 * --------------------
 * Switching the agent must take effect immediately, not only with the next
 * prompt. The upstream bot's V2 facade does not expose `session.switchAgent`,
 * so the switch goes through OpenCode's documented public endpoint
 * `POST /api/session/{sessionID}/agent`. That call needs the server URL and
 * the Basic credentials of the active OpenCode server.
 *
 * This module holds that request as a pure function with injected
 * dependencies, so it can be unit-tested in this repository. It is copied
 * verbatim into the installed Telegram bot package as
 * `app/services/agent-switch-request.js`, next to the thin
 * `app/services/agent-switch-service.js` that binds it to the bot.
 *
 * The switch is best effort: when the server refuses it, the caller keeps the
 * agent locally and the next prompt carries the agent as well.
 */

/** Timeout for one agent-switch request. */
export const AGENT_SWITCH_TIMEOUT_MS = 10000;

/**
 * Builds the Basic authorization header for an OpenCode server.
 *
 * @param {{ username?: string, password?: string } | undefined | null} server
 * @returns {string | undefined} the header value, or undefined when the
 *   server needs no credentials
 */
export function buildAuthHeader(server) {
  if (!server || typeof server.password !== "string" || server.password.length === 0) {
    return undefined;
  }
  const credentials = `${server.username ?? ""}:${server.password}`;
  return `Basic ${Buffer.from(credentials).toString("base64")}`;
}

/**
 * Builds the URL of the OpenCode agent-switch endpoint.
 *
 * @param {string} serverUrl
 * @param {string} sessionID
 * @returns {string}
 */
export function buildAgentSwitchUrl(serverUrl, sessionID) {
  const base = String(serverUrl ?? "").replace(/\/+$/, "");
  return `${base}/api/session/${encodeURIComponent(sessionID)}/agent`;
}

/**
 * Asks the OpenCode server to switch the session to another agent.
 *
 * @param {{ serverUrl?: string, auth?: string, sessionID?: string, agent?: string,
 *           fetchImpl?: typeof fetch, timeoutMs?: number }} options
 * @returns {Promise<{ ok: boolean, reason?: string, status?: number, error?: unknown }>}
 *   `ok` is true only when the server accepted the switch.
 */
export async function requestAgentSwitch(options = {}) {
  const {
    serverUrl,
    auth,
    sessionID,
    agent,
    fetchImpl,
    timeoutMs = AGENT_SWITCH_TIMEOUT_MS,
  } = options;

  if (!serverUrl || !sessionID || !agent) {
    return { ok: false, reason: "missing-input" };
  }

  const doFetch = fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== "function") {
    return { ok: false, reason: "no-fetch" };
  }

  let response;
  try {
    response = await doFetch(buildAgentSwitchUrl(serverUrl, sessionID), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(auth ? { Authorization: auth } : {}),
      },
      body: JSON.stringify({ agent }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { ok: false, reason: "request-failed", error };
  }

  if (!response?.ok) {
    return { ok: false, reason: "http-error", status: response?.status };
  }
  return { ok: true, status: response.status };
}
