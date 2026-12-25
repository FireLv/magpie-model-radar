import { DEFAULT_NOTIFY_SETTINGS, normalizeNotifySettings, validateNotifySettings } from "./notify.js";

export const DEFAULT_SETTINGS = Object.freeze({
  /** selected provider ids */
  providers: [],
  /** timer interval in minutes; 1..1440 */
  intervalMinutes: 30,
  /** whether the timer is enabled at all */
  auto: true,
  /** send one minimal chat request per model */
  probe: true,
  /** "chosen" = Magpie-enabled models, "all" = every model in the vendor list */
  probeScope: "chosen",
  /** call `magpie provider refresh <id>` before reading the list */
  refreshModels: true,
  /** per-request timeout for a probe */
  timeoutMs: 20000,
  /** concurrent probe requests */
  concurrency: 2,
  /** availability-change notifications (DingTalk / Bark) and their target pickers */
  notify: DEFAULT_NOTIFY_SETTINGS,
});

export const SETTINGS_LIMITS = Object.freeze({
  intervalMinutes: [1, 1440],
  timeoutMs: [1000, 60000],
  concurrency: [1, 8],
  providers: 64,
});

function intIn(value, [min, max], fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * Return a complete settings object from a partial one. Unknown or invalid
 * field values fall back to the base value rather than corrupting state.
 */
export function normalizeSettings(input, base = DEFAULT_SETTINGS) {
  const out = {
    providers: Array.isArray(base.providers) ? [...base.providers] : [],
    intervalMinutes: base.intervalMinutes,
    auto: base.auto,
    probe: base.probe,
    probeScope: base.probeScope,
    refreshModels: base.refreshModels,
    timeoutMs: base.timeoutMs,
    concurrency: base.concurrency,
    notify: normalizeNotifySettings(null, base.notify ?? DEFAULT_NOTIFY_SETTINGS),
  };
  if (!input || typeof input !== "object") return out;

  if (Array.isArray(input.providers)) {
    const seen = new Set();
    const ids = [];
    for (const raw of input.providers) {
      if (typeof raw !== "string") continue;
      const id = raw.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
      if (ids.length >= SETTINGS_LIMITS.providers) break;
    }
    out.providers = ids;
  }
  if (typeof input.intervalMinutes !== "undefined") out.intervalMinutes = intIn(input.intervalMinutes, SETTINGS_LIMITS.intervalMinutes, out.intervalMinutes);
  if (typeof input.auto === "boolean") out.auto = input.auto;
  if (typeof input.probe === "boolean") out.probe = input.probe;
  if (input.probeScope === "chosen" || input.probeScope === "all") out.probeScope = input.probeScope;
  if (typeof input.refreshModels === "boolean") out.refreshModels = input.refreshModels;
  if (typeof input.timeoutMs !== "undefined") out.timeoutMs = intIn(input.timeoutMs, SETTINGS_LIMITS.timeoutMs, out.timeoutMs);
  if (typeof input.concurrency !== "undefined") out.concurrency = intIn(input.concurrency, SETTINGS_LIMITS.concurrency, out.concurrency);
  if (input.notify !== undefined) out.notify = normalizeNotifySettings(input.notify, out.notify);
  return out;
}

export function validateSettingsPatch(input) {
  const errors = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) return ["settings 必须是 JSON 对象"];
  if (input.providers !== undefined) {
    if (!Array.isArray(input.providers) || input.providers.some((x) => typeof x !== "string")) {
      errors.push("providers 必须是字符串数组");
    } else if (input.providers.length > SETTINGS_LIMITS.providers) {
      errors.push(`providers 最多选择 ${SETTINGS_LIMITS.providers} 个`);
    }
  }
  for (const [name, [min, max]] of Object.entries({ intervalMinutes: SETTINGS_LIMITS.intervalMinutes, timeoutMs: SETTINGS_LIMITS.timeoutMs, concurrency: SETTINGS_LIMITS.concurrency })) {
    if (input[name] === undefined) continue;
    const n = Number(input[name]);
    if (!Number.isFinite(n) || n < min || n > max) errors.push(`${name} 必须在 ${min}–${max} 之间`);
  }
  if (input.probeScope !== undefined && input.probeScope !== "chosen" && input.probeScope !== "all") errors.push("probeScope 只能是 chosen 或 all");
  for (const name of ["auto", "probe", "refreshModels"]) {
    if (input[name] !== undefined && typeof input[name] !== "boolean") errors.push(`${name} 必须是布尔值`);
  }
  if (input.notify !== undefined) errors.push(...validateNotifySettings(input.notify));
  return errors;
}
