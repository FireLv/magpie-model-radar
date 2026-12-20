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

function isTimeoutError(error) {
  const name = error?.name || "";
  return name === "TimeoutError" || name === "AbortError" || error?.code === "ABORT_ERR";
}

function httpFailure(state, httpStatus, latencyMs, message) {
  return { state, httpStatus, latencyMs, message };
}

function classifyHttpStatus(httpStatus) {
  if (httpStatus === 429) return "rate_limited";
  if (httpStatus === 401 || httpStatus === 403) return "blocked";
  return "unavailable";
}

function codexFailed(payload, httpStatus, latencyMs) {
  const error = payload?.response?.error ?? payload?.error ?? null;
  const code = typeof error?.code === "string" ? error.code : "";
  const rawMessage = typeof error === "string" ? error : error?.message;
  const message = cleanMessage(rawMessage || code || "响应失败");
  const haystack = `${code} ${message}`.toLowerCase();
  let state = "unavailable";
  if (/rate.?limit|429/.test(haystack)) state = "rate_limited";
  else if (/not_allowed|permission|forbidden|unauthorized|401|403/.test(haystack)) state = "blocked";
  return httpFailure(state, httpStatus, latencyMs, message);
}

function codexEventOutcome(payload, httpStatus, latencyMs) {
  const type = typeof payload?.type === "string" ? payload.type : "";
  if (type === "response.completed") {
    return { state: "available", httpStatus, latencyMs, message: "" };
  }
  if (type === "response.failed" || type === "error") {
    return codexFailed(payload, httpStatus, latencyMs);
  }
  if (type === "response.incomplete") {
    const message = cleanMessage(payload?.response?.error?.message || "响应未完成");
    return { state: "available", httpStatus, latencyMs, message };
  }
  return null;
}

function codexStreamOutcome(text, httpStatus, latencyMs) {
  const raw = String(text || "");
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const dataLines = block.split(/\r?\n/).filter((line) => line.startsWith("data:"));
    if (dataLines.length === 0) continue;
    const data = dataLines.map((line) => line.slice(5).trimStart()).join("\n").trim();
    if (!data || data === "[DONE]") continue;
    try {
      const outcome = codexEventOutcome(JSON.parse(data), httpStatus, latencyMs);
      if (outcome) return outcome;
    } catch { /* not a JSON data line; keep looking */ }
  }
  // Some gateways answer a JSON body instead of an SSE stream.
  try {
    const payload = JSON.parse(raw);
    if (payload?.error) return codexFailed(payload, httpStatus, latencyMs);
    if (payload?.status === "completed") return { state: "available", httpStatus, latencyMs, message: "" };
  } catch { /* not JSON either */ }
  return null;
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

/**
 * Probe a model whose provider only accepts an "official interactive coding
 * client" request shape: Responses API, stream:true, plus the captured Codex
 * client headers from Magpie's client-shapes.json.
 *
 * A Responses stream reports failures inside an HTTP 200 SSE response.failed
 * event, so HTTP 2xx alone must not be counted as available.
 * @returns {{state: string, httpStatus: number|null, latencyMs: number, message: string}}
 */
export async function probeModelCodex(modelId, options = {}) {
  const {
    base = "http://127.0.0.1:3425",
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
    session = "",
    codexHeaders = {},
  } = options;
  const started = Date.now();
  const elapsed = () => Math.max(0, Date.now() - started);
  const headers = { "content-type": "application/json", accept: "text/event-stream", ...codexHeaders };
  if (session) headers["x-magpie-session"] = session;

  // The relay also rejects "plain text batch" requests and demands a
  // tool-calling coding-agent session, so the tiny request must carry tools.
  const body = {
    model: modelId,
    instructions: "You are a coding agent.",
    input: [{ role: "user", content: [{ type: "input_text", text: "ping" }] }],
    tools: [{
      type: "function",
      name: "shell",
      description: "Run a shell command",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false },
    }],
    tool_choice: "auto",
    max_output_tokens: 8,
    stream: true,
  };

  let res;
  try {
    res = await fetchImpl(`${base.replace(/\/+$/, "")}/v1/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      state: "unknown",
      httpStatus: null,
      latencyMs: elapsed(),
      message: isTimeoutError(error) ? `超时 ${timeoutMs}ms（结果未知）` : cleanMessage(error?.message || String(error)),
    };
  }

  let text = "";
  try {
    text = typeof res.text === "function" ? String(await res.text()).slice(0, MAX_BODY_BYTES) : "";
  } catch (error) {
    return {
      state: "unknown",
      httpStatus: res.status,
      latencyMs: elapsed(),
      message: isTimeoutError(error) ? `超时 ${timeoutMs}ms（结果未知）` : cleanMessage(error?.message || String(error)),
    };
  }
  const latencyMs = elapsed();

  if (!res.ok) {
    return httpFailure(classifyHttpStatus(res.status), res.status, latencyMs, errorFromBody(text) || `HTTP ${res.status}`);
  }

  const outcome = codexStreamOutcome(text, res.status, latencyMs);
  if (outcome) return outcome;
  return { state: "unknown", httpStatus: res.status, latencyMs, message: "HTTP 200 但没有读到 response.completed / response.failed（结果未知）" };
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
