// One availability probe = one minimal chat-completions request through the
// local Magpie gateway. It is deliberately tiny (8 output tokens).

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_ERROR_TEXT = 240;
const MAX_BODY_BYTES = 64 * 1024;

export const PROBE_STATES = Object.freeze([
  "available",
  "rate_limited",
  "blocked",
  "unavailable",
  "unknown",
]);

function cleanMessage(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_TEXT);
}

function errorFromBody(text) {
  const raw = typeof text === "string" ? text : "";
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw);
    const err = parsed?.error;
    if (typeof err === "string") return cleanMessage(err);
    if (err && typeof err.message === "string") return cleanMessage(err.message);
    if (typeof parsed?.message === "string") return cleanMessage(parsed.message);
  } catch {
    // Not JSON: truncate the response text instead.
  }
  return cleanMessage(raw);
}

async function readBody(res, cap = MAX_BODY_BYTES) {
  try {
    if (typeof res.text === "function") {
      const text = await res.text();
      return typeof text === "string" ? text.slice(0, cap) : "";
    }
  } catch {
    // Ignore: a broken body still leaves the status code to classify.
  }
  return "";
}

/**
 * Probe one model via Magpie's gateway.
 * @returns {{state: string, httpStatus: number|null, latencyMs: number, message: string}}
 */
export async function probeModel(modelId, options = {}) {
  const {
    base = "http://127.0.0.1:3425",
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
    session = "",
  } = options;
  const started = Date.now();
  const elapsed = () => Math.max(0, Date.now() - started);
  const headers = { "content-type": "application/json" };
  if (session) headers["x-magpie-session"] = session;

  let res;
  try {
    res = await fetchImpl(`${base.replace(/\/+$/, "")}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 8,
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const name = error?.name || "";
    const isTimeout = name === "TimeoutError" || name === "AbortError" || error?.code === "ABORT_ERR";
    return {
      state: "unknown",
      httpStatus: null,
      latencyMs: elapsed(),
      message: isTimeout ? `超时 ${timeoutMs}ms（结果未知）` : cleanMessage(error?.message || String(error)),
    };
  }

  const text = await readBody(res);
  const latencyMs = elapsed();
  if (res.ok) {
    return { state: "available", httpStatus: res.status, latencyMs, message: "" };
  }
  const message = errorFromBody(text) || `HTTP ${res.status}`;
  if (res.status === 429) return { state: "rate_limited", httpStatus: res.status, latencyMs, message };
  if (res.status === 401 || res.status === 403) return { state: "blocked", httpStatus: res.status, latencyMs, message };
  return { state: "unavailable", httpStatus: res.status, latencyMs, message };
}

export function stateLabel(state) {
  switch (state) {
    case "available": return "可用";
    case "rate_limited": return "限流";
    case "blocked": return "被拒";
    case "unavailable": return "不可用";
    default: return "未知";
  }
}
