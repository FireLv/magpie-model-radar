// Model Radar availability-change notifications.
//
// Two channels, each selected by checkbox in the page and multi-selectable:
//   - dingtalk: DingTalk custom robot webhook + optional 加签 secret.
//     sign = HMAC-SHA256(secret, `${timestamp}\n${secret}`), base64.
//   - bark: 虾推啥's push gateway per https://xtuis.cn/#instruction.
//     Token only: GET https://wx.xtuis.cn/<token>.send?text=<title>&desp=<body>
import { createHmac } from "node:crypto";

export const NOTIFY_CHANNELS = Object.freeze(["dingtalk", "bark"]);

export const DEFAULT_NOTIFY_SETTINGS = Object.freeze({
  enabled: false,
  channels: Object.freeze([]),
  dingtalk: Object.freeze({ webhook: "", secret: "" }),
  bark: Object.freeze({ token: "" }),
  providers: Object.freeze([]),
  models: Object.freeze([]),
});

export const AVAILABILITY_LABELS = Object.freeze({
  available: "可用",
  rate_limited: "限流",
  blocked: "被拒",
  unavailable: "不可用",
  unknown: "未知",
});

export const NOTIFY_LIMITS = Object.freeze({
  channels: 2,
  providers: 256,
  modelsPerProvider: 1024,
  targetsTotal: 4096,
});

export function availabilityLabel(state) {
  return AVAILABILITY_LABELS[state] || (state == null || state === "" ? "未知" : String(state));
}

/**
 * Availability-change push title:
 *   available   -> "XX站的XX模型等您来蹬"
 *   otherwise   -> "XX站的XX模型关停了"
 */
export function notificationTitle(providerName, modelName, state) {
  const site = providerName || "?";
  const model = modelName || "?";
  return state === "available"
    ? `${site}站的${model}模型等您来蹬`
    : `${site}站的${model}模型关停了`;
}

/** yyyy-MM-dd HH:mm:ss in China local time. */
export function formatPushTime(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value ?? "");
  const bj = new Date(d.getTime() + 8 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}:${pad(bj.getUTCSeconds())}`;
}

export function makeNotifySettings() {
  return {
    enabled: false,
    channels: [],
    dingtalk: { webhook: "", secret: "" },
    bark: { token: "" },
    providers: [],
    models: [],
  };
}

function cleanText(value, limit = 4096) {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

/** Normalize the notification block from state or a settings patch. */
export function normalizeNotifySettings(input, base = null) {
  const b = base && typeof base === "object" && !Array.isArray(base) ? base : makeNotifySettings();
  const src = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const out = makeNotifySettings();

  out.enabled = typeof src.enabled === "boolean" ? src.enabled : b.enabled === true;

  const rawChannels = Array.isArray(src.channels) ? src.channels : (Array.isArray(b.channels) ? b.channels : []);
  const channels = [];
  for (const raw of rawChannels) {
    if (typeof raw === "string" && NOTIFY_CHANNELS.includes(raw) && !channels.includes(raw)) channels.push(raw);
  }
  out.channels = channels;

  const bd = b.dingtalk && typeof b.dingtalk === "object" ? b.dingtalk : {};
  const sd = src.dingtalk && typeof src.dingtalk === "object" ? src.dingtalk : null;
  out.dingtalk = {
    webhook: cleanText(sd && typeof sd.webhook === "string" ? sd.webhook : bd.webhook),
    secret: cleanText(sd && typeof sd.secret === "string" ? sd.secret : bd.secret),
  };
  const bb = b.bark && typeof b.bark === "object" ? b.bark : {};
  const sb = src.bark && typeof src.bark === "object" ? src.bark : null;
  out.bark = {
    token: cleanText(sb && typeof sb.token === "string" ? sb.token : bb.token, 512),
  };

  // 0.1.13 stored a provider -> models map called targets. Migrate it to the
  // two-level dropdown selection: providers plus one deduplicated model list.
  let migrated = null;
  if (src.providers === undefined && src.models === undefined && src.targets && typeof src.targets === "object" && !Array.isArray(src.targets)) {
    migrated = { providers: Object.keys(src.targets), models: Object.values(src.targets).flat() };
  }
  out.providers = normalizeStringList(src.providers !== undefined ? src.providers : (migrated ? migrated.providers : b.providers), NOTIFY_LIMITS.providers);
  out.models = normalizeStringList(src.models !== undefined ? src.models : (migrated ? migrated.models : b.models), NOTIFY_LIMITS.targetsTotal);
  return out;
}

function normalizeStringList(value, limit) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(value)) return out;
  for (const raw of value) {
    if (out.length >= limit) break;
    if (typeof raw !== "string") continue;
    const item = raw.trim();
    if (!item) continue;
    const lower = item.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(item);
  }
  return out;
}

/**
 * targets is { [providerId]: [modelId, ...] }. Model ids are deduplicated and
 * matched case-insensitively (see notifyTargetMatches); their original casing
 * is kept so the page can still show the canonical id from the snapshot.
 */
export function normalizeNotifyTargets(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  let total = 0;
  let providers = 0;
  for (const [rawProvider, values] of Object.entries(raw)) {
    if (providers >= NOTIFY_LIMITS.providers) break;
    const provider = cleanText(rawProvider, 200);
    if (!provider) continue;
    if (!Array.isArray(values)) continue;
    const seen = new Set();
    const models = [];
    for (const rawModel of values) {
      if (models.length >= NOTIFY_LIMITS.modelsPerProvider || total >= NOTIFY_LIMITS.targetsTotal) break;
      if (typeof rawModel !== "string") continue;
      const model = rawModel.trim();
      if (!model) continue;
      const lower = model.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      models.push(model);
      total += 1;
    }
    if (models.length === 0) continue;
    out[provider] = models;
    providers += 1;
  }
  return out;
}

/** Model ids compare case-insensitively, as required by the notification target picker. */
export function notifyTargetMatches(targets, providerId, modelId) {
  if (!targets || typeof targets !== "object" || Array.isArray(targets)) return false;
  const list = targets[providerId];
  if (!Array.isArray(list)) return false;
  const needle = String(modelId).toLowerCase();
  return list.some((x) => typeof x === "string" && x.toLowerCase() === needle);
}

/** The notification target is the intersection of the selected provider list
 * and the deduplicated model list (model ids compare case-insensitively). */
export function isNotifyTarget(notify, providerId, modelId) {
  if (!notify || typeof notify !== "object" || Array.isArray(notify)) return false;
  if (Array.isArray(notify.providers) && Array.isArray(notify.models)) {
    if (!notify.providers.includes(providerId)) return false;
    const needle = String(modelId).toLowerCase();
    return notify.models.some((x) => typeof x === "string" && x.toLowerCase() === needle);
  }
  return notifyTargetMatches(notify, providerId, modelId);
}

export function validateNotifySettings(input) {
  const errors = [];
  if (input === null || typeof input !== "object" || Array.isArray(input)) return ["notify 必须是对象"];
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") errors.push("notify.enabled 必须是布尔值");
  if (input.channels !== undefined) {
    if (!Array.isArray(input.channels) || input.channels.some((x) => typeof x !== "string")) {
      errors.push("notify.channels 必须是字符串数组");
    } else {
      for (const channel of input.channels) {
        if (!NOTIFY_CHANNELS.includes(channel)) errors.push(`未知通知渠道：${channel}`);
      }
      if (input.channels.length > NOTIFY_LIMITS.channels) errors.push(`通知渠道最多 ${NOTIFY_LIMITS.channels} 个`);
    }
  }
  for (const [name, fields] of [["dingtalk", ["webhook", "secret"]], ["bark", ["token"]]]) {
    if (input[name] === undefined) continue;
    if (!input[name] || typeof input[name] !== "object" || Array.isArray(input[name])) {
      errors.push(`notify.${name} 必须是对象`);
      continue;
    }
    for (const field of fields) {
      if (input[name][field] !== undefined && typeof input[name][field] !== "string") {
        errors.push(`notify.${name}.${field} 必须是字符串`);
      }
    }
  }
  if (input.targets !== undefined) {
    if (!input.targets || typeof input.targets !== "object" || Array.isArray(input.targets)) {
      errors.push("notify.targets 必须是对象");
    } else {
      for (const [provider, models] of Object.entries(input.targets)) {
        if (!Array.isArray(models) || models.some((x) => typeof x !== "string")) {
          errors.push(`notify.targets.${provider} 必须是字符串数组`);
        }
      }
    }
  }
  for (const name of ["providers", "models"]) {
    if (input[name] !== undefined && (!Array.isArray(input[name]) || input[name].some((x) => typeof x !== "string"))) {
      errors.push(`notify.${name} 必须是字符串数组`);
    }
  }
  return errors;
}

/**
 * Which availability entries changed state, restricted to configured targets.
 * A state with no previous observation is a first baseline and is not a change.
 */
export function availabilityChanges(previous, current, notify) {
  const out = [];
  if (!current || typeof current !== "object") return out;
  for (const [key, after] of Object.entries(current)) {
    const before = previous && typeof previous === "object" ? previous[key] : null;
    if (!before || !after || typeof before !== "object" || typeof after !== "object") continue;
    const from = before.state;
    const to = after.state;
    if (typeof from !== "string" || typeof to !== "string" || from === to) continue;
    const slash = key.indexOf("/");
    if (slash <= 0 || slash === key.length - 1) continue;
    if (!isNotifyTarget(notify, key.slice(0, slash), key.slice(slash + 1))) continue;
    out.push({ key, from, to });
  }
  return out;
}

export function buildAvailabilityMessage({ modelName, modelId, providerName, providerId, from, to, checkedAt, sites }) {
  const name = modelName || modelId || "?";
  const title = notificationTitle(providerName || providerId, name, to);
  const lines = [
    `${name}模型变为${availabilityLabel(to)}，时间为${formatPushTime(checkedAt)}`,
    "该模型的所有站点可用性：",
  ];
  const siteList = Array.isArray(sites) && sites.length
    ? sites
    : [{ name: providerName || providerId || "?", available: to === "available" }];
  for (const site of siteList) {
    const raw = String(site.name || site.providerName || "?");
    const siteName = raw.endsWith("站") ? raw : `${raw}站`;
    lines.push(`${siteName}  ${site.available ? "可用" : "不可用"}`);
  }
  return { title, body: lines.join("\n") };
}

export function dingTalkSignedUrl(webhook, secret, timestamp = Date.now()) {
  const url = new URL(webhook);
  const trimmed = typeof secret === "string" ? secret.trim() : "";
  if (trimmed) {
    const ts = String(timestamp);
    const sign = createHmac("sha256", trimmed).update(`${ts}\n${trimmed}`).digest("base64");
    url.searchParams.set("timestamp", ts);
    url.searchParams.set("sign", sign);
  }
  return url.toString();
}

async function readText(res) {
  try { return typeof res.text === "function" ? await res.text() : ""; } catch { return ""; }
}

export async function sendDingTalk(settings, message, fetchImpl = fetch) {
  const webhook = cleanText(settings?.webhook);
  if (!webhook) return { channel: "dingtalk", ok: false, error: "未填写 Webhook 地址" };
  let url;
  try {
    url = dingTalkSignedUrl(webhook, cleanText(settings?.secret));
  } catch {
    return { channel: "dingtalk", ok: false, error: "Webhook 地址无效" };
  }
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ msgtype: "text", text: { content: message.body ? `${message.title}\n${message.body}` : message.title } }),
      signal: AbortSignal.timeout(10000),
    });
    const text = await readText(res);
    let data = null;
    try { data = JSON.parse(text); } catch { /* keep raw */ }
    const errCode = data && typeof data.errcode === "number" ? data.errcode : null;
    if (!res.ok || (errCode !== null && errCode !== 0)) {
      return { channel: "dingtalk", ok: false, status: res.status, error: String(data?.errmsg || text || `HTTP ${res.status}`).slice(0, 200) };
    }
    return { channel: "dingtalk", ok: true, status: res.status };
  } catch (error) {
    return { channel: "dingtalk", ok: false, error: String(error?.message || error).slice(0, 200) };
  }
}

export function barkUrl(token, message) {
  const clean = cleanText(token, 512);
  if (!clean) return "";
  const url = new URL(`https://wx.xtuis.cn/${encodeURIComponent(clean)}.send`);
  url.searchParams.set("text", message.title || "");
  if (message.body) url.searchParams.set("desp", message.body);
  return url.toString();
}

export async function sendBark(settings, message, fetchImpl = fetch) {
  const token = cleanText(settings?.token, 512);
  if (!token) return { channel: "bark", ok: false, error: "未填写 Bark token" };
  const url = barkUrl(token, message);
  try {
    const res = await fetchImpl(url, { method: "GET", signal: AbortSignal.timeout(10000) });
    const text = await readText(res);
    let data = null;
    try { data = JSON.parse(text); } catch { /* text response */ }
    const plain = String(text || "").trim();
    const code = data && data.code !== undefined ? Number(data.code) : null;
    const okBody = data !== null
      ? (code === null ? data.ok !== false && !data.error : code === 0 || code === 200)
      : (!plain || /success|成功/i.test(plain));
    if (!res.ok || !okBody) {
      return { channel: "bark", ok: false, status: res.status, error: String(data?.msg || data?.message || text || `HTTP ${res.status}`).slice(0, 200) };
    }
    return { channel: "bark", ok: true, status: res.status, msgId: data?.msg_id ?? data?.msgid ?? null, detail: plain.slice(0, 200) };
  } catch (error) {
    return { channel: "bark", ok: false, error: String(error?.message || error).slice(0, 200) };
  }
}

export function sendNotification(channel, notifySettings, message, fetchImpl = fetch) {
  if (channel === "dingtalk") return sendDingTalk(notifySettings?.dingtalk, message, fetchImpl);
  if (channel === "bark") return sendBark(notifySettings?.bark, message, fetchImpl);
  return Promise.resolve({ channel, ok: false, error: "未知通知渠道" });
}
