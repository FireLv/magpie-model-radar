// The Model Radar page's local service: stores settings, runs the timer,
// snapshots each chosen provider's model list, and records probe results.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

import { gatewayBase, magpieDirs, readClientShapes, readProviderCatalog } from "./magpie-data.js";
import { probeModel, probeModelCodex } from "./probe.js";
import { refreshProviderModels, schedulePluginReload } from "./magpie-cli.js";
import { DEFAULT_SETTINGS, normalizeSettings, validateSettingsPatch } from "./settings.js";
import {
  availabilityChanges,
  buildAvailabilityMessage,
  isNotifyTarget,
  normalizeNotifySettings,
  sendNotification,
  validateNotifySettings,
  NOTIFY_CHANNELS,
} from "./notify.js";

export const SERVICE_BUILD = "model-radar@0.1.17";
export const DEFAULT_PORT = 18791;
export const STATE_VERSION = 1;
export const HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const HISTORY_MAX_ENTRIES = 5000;

const PAGE_ROOT = fileURLToPath(new URL("../page/", import.meta.url));
const MAX_TIMER_MS = 2_147_483_647;
const PORT_RETRY_WINDOW_MS = 20_000;
const BODY_LIMIT = 64 * 1024;
const CODEX_PROBE_MIN_TIMEOUT_MS = 60_000;
const SERVICE_LIMITS = Object.freeze({
  bodyBytes: BODY_LIMIT,
  requestTimeoutMs: 120_000,
  headersTimeoutMs: 10_000,
});
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};
const STATIC_FILES = new Set(["app.html", "app.js", "style.css", "icon.svg"]);
const TOKEN_HEADER = "x-model-radar-key";
const MARKER_HEADER = "x-magpie-model-radar";

function initialState() {
  return {
    version: STATE_VERSION,
    settings: normalizeSettings(null),
    snapshots: {},
    availability: {},
    lastRun: null,
    history: [],
    notifyLog: [],
  };
}

function asObject(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

export function pruneHistory(history, nowMs = Date.now()) {
  if (!Array.isArray(history)) return [];
  const cutoff = nowMs - HISTORY_RETENTION_MS;
  return history.filter((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const at = Date.parse(entry.finishedAt || entry.startedAt || "");
    return Number.isFinite(at) && at >= cutoff;
  }).slice(-HISTORY_MAX_ENTRIES);
}

function loadStateFile(file, nowMs = Date.now()) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return initialState();
    throw error;
  }
  const parsed = JSON.parse(raw);
  const s = asObject(parsed);
  return {
    version: STATE_VERSION,
    settings: normalizeSettings(s.settings),
    snapshots: asObject(s.snapshots),
    availability: asObject(s.availability),
    lastRun: s.lastRun && typeof s.lastRun === "object" ? s.lastRun : null,
    history: pruneHistory(s.history, nowMs),
    notifyLog: Array.isArray(s.notifyLog) ? s.notifyLog.slice(-50) : [],
  };
}

function saveStateFile(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const json = JSON.stringify(state, null, 2);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, json, "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, json, "utf8");
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

function isoAt(nowMs) {
  return new Date(nowMs).toISOString();
}

function timeoutError(timeoutMs) {
  return `超时 ${timeoutMs}ms`;
}

/** Keep the page key in the plugin data dir so a plugin-host reload does not
 * invalidate a page that is already open in a Magpie frame. */
function loadOrCreatePageKey(file) {
  try {
    const value = fs.readFileSync(file, "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(value)) return value;
  } catch { /* first start, or unreadable: make a new one below */ }
  const key = randomBytes(32).toString("hex");
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, key, { encoding: "utf8", mode: 0o600 });
  } catch { /* fall back to a per-process key if the file cannot be written */ }
  return key;
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function probeExistingRadar(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/_health`, { signal: AbortSignal.timeout(500) });
    if (!res.ok) return null;
    const data = await res.json();
    return data && data.ok === true && typeof data.build === "string" ? data : null;
  } catch {
    return null;
  }
}

/**
 * Turn an EADDRINUSE race into a short retry: after 停用→启用 Magpie starts
 * the new plugin host before the old one has necessarily released its port.
 * The old service drops within a few hundred ms. Waiting 5s keeps the page
 * from showing a hard "Failed to start server" on every toggle.
 */
async function listenLocal(server, port) {
  const deadline = Date.now() + PORT_RETRY_WINDOW_MS;
  let lastError = null;
  for (;;) {
    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, "127.0.0.1");
      });
      return;
    } catch (error) {
      if (error?.code !== "EADDRINUSE") throw error;
      lastError = error;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const occupant = await probeExistingRadar(port);
      if (occupant && !String(occupant.build).startsWith("model-radar@")) {
        throw new Error(`127.0.0.1:${port} 被其他程序占用（build ${occupant.build}），请在插件选项里换一个 port`);
      }
      await sleep(Math.min(150, Math.max(1, deadline - Date.now())));
    }
  }
  const occupant = await probeExistingRadar(port);
  const suffix = occupant ? `（正在应答的 build 为 ${occupant.build}）` : "";
  throw new Error(`127.0.0.1:${port} 仍被占用${suffix}；如果是旧实例，稍后重试或换一个 port。${lastError?.message || ""}`);
}

async function mapLimit(items, limit, worker) {
  let next = 0;
  const results = new Array(items.length);
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Turn the new model list into a snapshot. On the first run added/removed are
 * intentionally empty (baseline only): never call every first-seen model new.
 */
export function buildSnapshot(previous, models, nowIso, fetchedAt) {
  const prevModels = Array.isArray(previous?.models) ? previous.models : null;
  const prevIds = new Set((prevModels ?? []).map((m) => m.id));
  const nextIds = new Set(models.map((m) => m.id));
  const added = prevModels === null ? [] : models.filter((m) => !prevIds.has(m.id)).map((m) => m.id);
  const removed = prevModels === null ? [] : (prevModels ?? []).filter((m) => !nextIds.has(m.id)).map((m) => m.id);
  return {
    ...(previous && previous.updatedAt ? { firstSeenAt: previous.firstSeenAt ?? previous.updatedAt } : { firstSeenAt: nowIso }),
    updatedAt: nowIso,
    fetchedAt: fetchedAt ?? null,
    models,
    added,
    removed,
  };
}

export function countRunSummary(lastRun) {
  const s = lastRun?.summary ?? {};
  return {
    models: s.models ?? 0,
    probed: s.probed ?? 0,
    available: s.available ?? 0,
    rate_limited: s.rate_limited ?? 0,
    blocked: s.blocked ?? 0,
    unavailable: s.unavailable ?? 0,
    unknown: s.unknown ?? 0,
  };
}

function classifyCounts(availabilityList) {
  const out = { available: 0, rate_limited: 0, blocked: 0, unavailable: 0, unknown: 0 };
  for (const x of availabilityList) if (x && out[x.state] !== undefined) out[x.state] += 1;
  return out;
}

/**
 * Start the page's loopback HTTP service.
 * Tests inject readCatalog/refreshProvider/runProbe/now instead of real files.
 */
export async function startModelRadarService(options = {}) {
  const requestedPort = Number(options.port);
  const port = Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort < 65536
    ? requestedPort
    : DEFAULT_PORT;
  const dirs = magpieDirs(options.env ?? process.env);
  const configDir = options.magpieDir ? path.resolve(options.magpieDir) : dirs.config;
  const cacheDir = options.cacheDir ? path.resolve(options.cacheDir) : dirs.cache;
  const stateFile = options.stateFile
    ? path.resolve(options.stateFile)
    : path.join(configDir, "plugin-data", "magpie-model-radar", "state.json");
  const pluginRoot = options.pluginRoot
    ? path.resolve(options.pluginRoot)
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const readCatalog = typeof options.readCatalog === "function"
    ? options.readCatalog
    : () => readProviderCatalog({ configDir, cacheDir });
  const refreshProvider = typeof options.refreshProvider === "function"
    ? options.refreshProvider
    : (id) => refreshProviderModels(id, { cliPath: options.magpieCli });
  const runProbe = typeof options.runProbe === "function"
    ? options.runProbe
    : (model, cfg) => probeModel(model, { ...cfg, base: options.gatewayUrl ?? gatewayBase(options.env ?? process.env) });
  const runCodexProbe = typeof options.runCodexProbe === "function"
    ? options.runCodexProbe
    : (model, cfg) => probeModelCodex(model, { ...cfg, base: options.gatewayUrl ?? gatewayBase(options.env ?? process.env) });
  const readCodexShape = typeof options.readCodexShape === "function"
    ? options.readCodexShape
    : () => readClientShapes({ configDir });
  const notifyFetch = typeof options.notifyFetch === "function" ? options.notifyFetch : fetch;
  const pageKeyFile = path.join(path.dirname(stateFile), "page-key");
  const pageKey = loadOrCreatePageKey(pageKeyFile);

  let state;
  let loadWarning = null;
  try {
    state = loadStateFile(stateFile, now());
  } catch (error) {
    state = initialState();
    loadWarning = `状态文件读不出来：${errorText(error)}`;
  }
  let timer = null;
  let nextRunAt = null;
  let currentRun = null;
  let closed = false;
  let lastReloadRequestAt = 0;

  function persist() {
    try {
      saveStateFile(stateFile, state);
    } catch (error) {
      loadWarning = `状态保存失败：${errorText(error)}`;
      console.error(`[model-radar] ${loadWarning}`);
    }
  }

  function clearTimer() {
    if (timer) clearTimeout(timer);
    timer = null;
    nextRunAt = null;
  }

  function armTimer(fromNow = false) {
    clearTimer();
    if (closed) return;
    if (!state.settings.auto || state.settings.providers.length === 0) return;
    const intervalMs = state.settings.intervalMinutes * 60_000;
    let at;
    if (fromNow) at = now() + intervalMs;
    else {
      const finished = Date.parse(state.lastRun?.finishedAt ?? "");
      at = Number.isFinite(finished) ? finished + intervalMs : now() + intervalMs;
      if (at < now() + 1_000) at = now() + 1_000;
    }
    nextRunAt = at;
    const delay = Math.max(0, Math.min(MAX_TIMER_MS, at - now()));
    timer = setTimeout(() => {
      timer = null;
      nextRunAt = null;
      void requestRun("timer");
    }, delay);
    timer.unref?.();
  }

  function getView() {
    let catalog;
    try {
      catalog = readCatalog();
    } catch (error) {
      catalog = { ok: false, warnings: [errorText(error)], providers: [] };
    }
    const providers = (catalog.providers ?? []).map((p) => ({
      id: p.id,
      name: p.name,
      off: p.off === true,
      ready: p.ready,
      fetchedAt: p.fetchedAt ?? null,
      modelCount: p.modelCount ?? (p.models?.length ?? 0),
      chosenCount: p.chosenCount ?? 0,
      selected: state.settings.providers.includes(p.id),
    }));
    const warnings = [...(catalog.warnings ?? [])];
    if (loadWarning) warnings.unshift(loadWarning);
    return {
      ok: true,
      build: SERVICE_BUILD,
      now: isoAt(now()),
      settings: state.settings,
      providers,
      snapshots: state.snapshots,
      availability: state.availability,
      lastRun: state.lastRun,
      history: state.history,
      notifyLog: state.notifyLog ?? [],
      running: currentRun !== null,
      nextRunAt: nextRunAt === null ? null : isoAt(nextRunAt),
      warnings,
    };
  }

  function providerDisplayName(pid) {
    try {
      return (readCatalog().providers ?? []).find((x) => x.id === pid)?.name || pid;
    } catch {
      return pid;
    }
  }

  function collectModelSites(modelId) {
    const needle = String(modelId).toLowerCase();
    let names = new Map();
    try {
      names = new Map((readCatalog().providers ?? []).map((p) => [p.id, p.name || p.id]));
    } catch { /* keep provider ids */ }
    const sites = [];
    for (const [pid, snap] of Object.entries(state.snapshots ?? {})) {
      const hit = (snap?.models ?? []).find((m) => String(m.id).toLowerCase() === needle);
      if (!hit) continue;
      sites.push({ name: names.get(pid) || pid, available: state.availability?.[`${pid}/${hit.id}`]?.state === "available" });
    }
    sites.sort((a, b) => String(a.name).localeCompare(String(b.name), "zh-CN"));
    return sites;
  }

  function buildChangeMessage(change) {
    const slash = change.key.indexOf("/");
    const pid = change.key.slice(0, slash);
    const mid = change.key.slice(slash + 1);
    const models = state.snapshots?.[pid]?.models;
    const model = Array.isArray(models)
      ? models.find((m) => String(m.id).toLowerCase() === mid.toLowerCase())
      : null;
    const providerName = providerDisplayName(pid);
    return buildAvailabilityMessage({
      modelName: model?.name || model?.id || mid,
      modelId: model?.id || mid,
      providerName,
      providerId: pid,
      from: change.from,
      to: change.to,
      checkedAt: state.availability?.[change.key]?.checkedAt || isoAt(now()),
      sites: collectModelSites(model?.id || mid),
    });
  }

  async function deliverAvailabilityNotifications(changes) {
    const cfg = state.settings.notify;
    if (!cfg || cfg.enabled !== true || !Array.isArray(cfg.channels) || cfg.channels.length === 0) return null;
    if (!Array.isArray(changes) || changes.length === 0) return null;
    let sent = 0;
    let failed = 0;
    const entries = [];
    for (const change of changes) {
      const message = buildChangeMessage(change);
      const results = await Promise.all(cfg.channels.map((channel) => sendNotification(channel, cfg, message, notifyFetch)));
      for (const r of results) {
        if (r?.ok) sent += 1;
        else failed += 1;
      }
      entries.push({
        at: isoAt(now()),
        key: change.key,
        from: change.from,
        to: change.to,
        title: message.title,
        body: message.body,
        results,
      });
    }
    state.notifyLog = [...(state.notifyLog ?? []), ...entries].slice(-50);
    persist();
    return { changes: changes.length, sent, failed };
  }

  function sampleNotification() {
    const notify = state.settings.notify || {};
    for (const pid of Array.isArray(notify.providers) ? notify.providers : []) {
      for (const mid of Array.isArray(notify.models) ? notify.models : []) {
        const model = (state.snapshots?.[pid]?.models ?? []).find(
          (m) => String(m.id).toLowerCase() === String(mid).toLowerCase(),
        );
        if (model && isNotifyTarget(notify, pid, model.id)) return { modelName: model.name || model.id, modelId: model.id, providerId: pid, providerName: providerDisplayName(pid) };
      }
    }
    for (const [pid, snap] of Object.entries(state.snapshots ?? {})) {
      const model = Array.isArray(snap?.models) ? snap.models[0] : null;
      if (model) return { modelName: model.name || model.id, modelId: model.id, providerId: pid, providerName: providerDisplayName(pid) };
    }
    return { modelName: "模型雷达", modelId: "model-radar", providerId: "model-radar", providerName: "模型雷达" };
  }

  async function executeRun(trigger) {
    const started = Date.now();
    const startedAt = isoAt(started);
    const settings = state.settings;
    const errors = [];
    const providerSummaries = [];
    const summary = { models: 0, probed: 0, available: 0, rate_limited: 0, blocked: 0, unavailable: 0, unknown: 0 };
    const previousAvailability = { ...state.availability };

    try {
      if (settings.providers.length === 0) {
        errors.push("未选择供应商");
      }

      // 1) Refresh each selected provider's vendor model list, then read state.
      for (const id of settings.providers) {
        if (!settings.refreshModels) break;
        try {
          await refreshProvider(id);
        } catch (error) {
          errors.push(`${id}: 模型列表刷新失败：${errorText(error)}`);
        }
      }

      let catalog = { providers: [] };
      try {
        catalog = readCatalog();
      } catch (error) {
        errors.push(`读供应商列表失败：${errorText(error)}`);
      }

      const nowIso = isoAt(now());
      for (const id of settings.providers) {
        const p = (catalog.providers ?? []).find((x) => x.id === id);
        if (!p) {
          errors.push(`${id}: 供应商不在 Magpie 的列表中`);
          continue;
        }
        const models = Array.isArray(p.models) ? p.models : [];
        const previous = state.snapshots[id] ?? null;
        const snapshot = buildSnapshot(previous, models, nowIso, p.fetchedAt ?? null);
        state.snapshots[id] = snapshot;
        providerSummaries.push({
          id,
          name: p.name ?? id,
          modelCount: models.length,
          chosenCount: p.chosenCount ?? 0,
          added: snapshot.added.length,
          removed: snapshot.removed.length,
        });
        summary.models += models.length;
      }

      // 2) Probe every model in the requested scope.
      if (settings.probe) {
        const targets = [];
        const codexShape = readCodexShape();
        for (const id of settings.providers) {
          const snap = state.snapshots[id];
          if (!snap || !Array.isArray(snap.models)) continue;
          const provider = (catalog.providers ?? []).find((x) => x.id === id);
          for (const m of snap.models) {
            if (settings.probeScope === "chosen" && m.selected !== true) continue;
            targets.push({ key: `${id}/${m.id}`, model: m.id, provider });
          }
        }
        summary.probed = targets.length;
        const session = `magpie-model-radar/${started}`;
        const results = await mapLimit(targets, settings.concurrency, async (target) => {
          const result = await probeTarget(target.provider, target.key, session, codexShape);
          return { key: target.key, result };
        });
        const checkedAt = isoAt(now());
        for (const { key, result } of results) {
          if (!result || typeof result !== "object") continue;
          state.availability[key] = {
            state: result.state ?? "unknown",
            httpStatus: result.httpStatus ?? null,
            latencyMs: typeof result.latencyMs === "number" ? result.latencyMs : null,
            message: typeof result.message === "string" ? result.message.slice(0, 240) : "",
            checkedAt,
          };
        }
        Object.assign(summary, classifyCounts(results.map(({ result }) => result).filter(Boolean)));
      }
    } catch (error) {
      errors.push(errorText(error));
    }

    let notifyResult = null;
    try {
      if (settings.notify?.enabled) {
        const changes = availabilityChanges(previousAvailability, state.availability, settings.notify);
        notifyResult = await deliverAvailabilityNotifications(changes);
      }
    } catch (error) {
      console.error(`[model-radar] notify failed: ${errorText(error)}`);
    }

    const finished = Date.now();
    const lastRun = {
      startedAt,
      finishedAt: isoAt(finished),
      trigger,
      durationMs: finished - started,
      outcome: errors.length === 0 ? "ok" : (providerSummaries.length > 0 ? "partial" : "error"),
      summary,
      providers: providerSummaries,
      errors: errors.slice(0, 20),
      notify: notifyResult,
    };
    state.lastRun = lastRun;
    state.history = pruneHistory([...(state.history ?? []), {
      startedAt, finishedAt: lastRun.finishedAt, trigger, outcome: lastRun.outcome, summary, durationMs: lastRun.durationMs,
    }], finished);
    persist();
    return lastRun;
  }

  function requestRun(trigger = "manual") {
    if (currentRun) return { ok: true, started: false, running: true };
    currentRun = executeRun(trigger)
      .catch((error) => {
        console.error(`[model-radar] run failed: ${errorText(error)}`);
      })
      .finally(() => {
        currentRun = null;
        armTimer();
      });
    return { ok: true, started: true, running: true };
  }

  async function probeTarget(provider, key, session, codexShape = readCodexShape()) {
    if (provider?.codexAsSent === true && codexShape?.headers) {
      return runCodexProbe(key, {
        // The Codex-shaped gate round trip takes ~35s when it is busy.
        timeoutMs: Math.max(state.settings.timeoutMs, CODEX_PROBE_MIN_TIMEOUT_MS),
        session,
        codexHeaders: codexShape.headers,
      });
    }
    return runProbe(key, { timeoutMs: state.settings.timeoutMs, session });
  }

  async function probeOne(key) {
    const slash = key.indexOf("/");
    if (slash <= 0 || slash === key.length - 1) return { status: 400, error: "模型 key 格式是 provider/model" };
    const pid = key.slice(0, slash);
    const mid = key.slice(slash + 1);
    const snap = state.snapshots?.[pid];
    const model = Array.isArray(snap?.models) ? snap.models.find((m) => m.id === mid) : null;
    if (!model) return { status: 404, error: `模型不在当前快照里：${key}` };

    let provider = null;
    let catalog = null;
    try { catalog = readCatalog(); } catch { /* fall through with no provider */ }
    provider = (catalog?.providers ?? []).find((x) => x.id === pid) ?? null;
    const session = `magpie-model-radar/probe-one/${Date.now()}`;
    const result = await probeTarget(provider, key, session);
    const previousState = state.availability[key]?.state;
    const checkedAt = isoAt(now());
    const entry = {
      state: result.state ?? "unknown",
      httpStatus: result.httpStatus ?? null,
      latencyMs: typeof result.latencyMs === "number" ? result.latencyMs : null,
      message: typeof result.message === "string" ? result.message.slice(0, 240) : "",
      checkedAt,
    };
    state.availability[key] = entry;
    persist();
    if (previousState && previousState !== entry.state) {
      try {
        const changes = availabilityChanges(
          { [key]: { state: previousState } },
          { [key]: entry },
          state.settings.notify,
        );
        await deliverAvailabilityNotifications(changes);
      } catch (error) {
        console.error(`[model-radar] notify failed: ${errorText(error)}`);
      }
    }
    return {
      ok: true,
      key,
      model: { id: model.id, name: model.name || model.id },
      provider: { id: pid, name: provider?.name || pid },
      result: entry,
    };
  }

  function tokenOK(req) {
    const supplied = req.headers[TOKEN_HEADER];
    if (typeof supplied !== "string") return false;
    const a = Buffer.from(supplied, "utf8");
    const b = Buffer.from(pageKey, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  function hostAllowed(req) {
    const value = req.headers.host;
    if (typeof value !== "string" || !value) return false;
    try {
      const u = new URL(`http://${value}`);
      return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
    } catch {
      return false;
    }
  }

  function originAllowed(req) {
    const origin = req.headers.origin;
    if (origin === undefined || origin === "null") return true;
    try {
      const u = new URL(origin);
      return u.hostname === "127.0.0.1" || u.hostname === "localhost";
    } catch {
      return false;
    }
  }

  // A Magpie page runs in a sandboxed frame with an opaque ("null") origin.
  // Its fetch to the loopback service is therefore cross-origin: every API
  // response must carry the matching CORS headers, and a JSON POST needs a
  // preflight answer. (This is why a direct top-level visit can work while
  // the same page inside Magpie says "Failed to fetch".)
  function applyCors(req, res) {
    const origin = req.headers.origin;
    if (origin === "null") {
      res.setHeader("access-control-allow-origin", "null");
      res.setHeader("vary", "Origin");
      return;
    }
    if (typeof origin === "string" && origin) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "Origin");
    }
  }

  function sendJson(res, status, data, extraHeaders = {}) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
      ...extraHeaders,
    });
    res.end(body);
  }

  async function readJsonBody(req) {
    let text = "";
    for await (const chunk of req) {
      text += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (text.length > BODY_LIMIT) throw Object.assign(new Error("请求体太大"), { status: 413 });
    }
    if (!text.trim()) return {};
    try {
      const value = JSON.parse(text);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
      return value;
    } catch {
      throw Object.assign(new Error("请求体必须是 JSON 对象"), { status: 400 });
    }
  }

  async function handle(req, res) {
    if (!hostAllowed(req) || !originAllowed(req)) {
      sendJson(res, 403, { error: "Host 或 Origin 不被允许" });
      return;
    }
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;
    const isApiPath = pathname.startsWith("/api/");
    if (isApiPath) applyCors(req, res);
    if (isApiPath && req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-methods": "GET, HEAD, POST, OPTIONS",
        "access-control-allow-headers": "x-model-radar-key, content-type, accept",
        "access-control-allow-private-network": "true",
        "access-control-max-age": "600",
        "content-length": "0",
      });
      res.end();
      return;
    }

    if (pathname === "/_health" && req.method === "GET") {
      sendJson(res, 200, { ok: true, build: SERVICE_BUILD });
      return;
    }
    if (pathname === "/api/state" && req.method === "GET") {
      if (!tokenOK(req)) return sendJson(res, 401, { error: "页面密钥无效" });
      sendJson(res, 200, getView());
      return;
    }
    if (pathname === "/api/settings" && req.method === "POST") {
      if (!tokenOK(req)) return sendJson(res, 401, { error: "页面密钥无效" });
      const body = await readJsonBody(req);
      const errors = validateSettingsPatch(body);
      if (errors.length) return sendJson(res, 400, { error: errors.join("；") });
      state.settings = normalizeSettings({ ...state.settings, ...body }, state.settings);
      persist();
      armTimer(true);
      sendJson(res, 200, { ok: true, settings: state.settings });
      return;
    }
    if (pathname === "/api/run" && req.method === "POST") {
      if (!tokenOK(req)) return sendJson(res, 401, { error: "页面密钥无效" });
      await readJsonBody(req).catch(() => ({}));
      sendJson(res, 200, requestRun("manual"));
      return;
    }
    if (pathname === "/api/probe" && req.method === "POST") {
      if (!tokenOK(req)) return sendJson(res, 401, { error: "页面密钥无效" });
      const body = await readJsonBody(req);
      const key = typeof body.key === "string" ? body.key.trim() : "";
      if (!key) return sendJson(res, 400, { error: "缺少模型 key" });
      const outcome = await probeOne(key);
      if (outcome.error) return sendJson(res, outcome.status || 400, { error: outcome.error });
      sendJson(res, 200, outcome);
      return;
    }
    if (pathname === "/api/notify/test" && req.method === "POST") {
      if (!tokenOK(req)) return sendJson(res, 401, { error: "页面密钥无效" });
      const body = await readJsonBody(req);
      const channel = typeof body.channel === "string" ? body.channel : "";
      if (!NOTIFY_CHANNELS.includes(channel)) return sendJson(res, 400, { error: "channel 只能是 dingtalk 或 bark" });
      let cfg = state.settings.notify;
      if (body.notify !== undefined) {
        const errors = validateNotifySettings(body.notify);
        if (errors.length) return sendJson(res, 400, { error: errors.join("；") });
        cfg = normalizeNotifySettings(body.notify, state.settings.notify);
      }
      const sample = sampleNotification();
      const message = buildAvailabilityMessage({
        ...sample,
        from: "unknown",
        to: "available",
        checkedAt: isoAt(now()),
        sites: collectModelSites(sample.modelId),
      });
      message.body = `这是一条模拟推送，用于验证模型雷达的通知渠道。\n${message.body}`;
      const result = await sendNotification(channel, cfg, message, notifyFetch);
      state.notifyLog = [...(state.notifyLog ?? []), {
        at: isoAt(now()), test: true, key: `${sample.providerId}/${sample.modelId}`,
        title: message.title, body: message.body, results: [result],
      }].slice(-50);
      persist();
      sendJson(res, 200, { ok: result.ok === true, channel, result, message });
      return;
    }
    if (pathname === "/api/reload" && req.method === "POST") {
      if (!tokenOK(req)) return sendJson(res, 401, { error: "页面密钥无效" });
      await readJsonBody(req).catch(() => ({}));
      if (Date.now() - lastReloadRequestAt < 5000) return sendJson(res, 200, { ok: true, reloading: true, duplicate: true });
      const reload = schedulePluginReload(pluginRoot, { cliPath: options.magpieCli, port });
      if (!reload.ok) return sendJson(res, 500, { error: reload.error || "重载失败" });
      lastReloadRequestAt = Date.now();
      sendJson(res, 200, reload);
      return;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      let name;
      try {
        name = decodeURIComponent(pathname.replace(/^\/+/, "")) || "app.html";
      } catch {
        name = "";
      }
      if (name === "" || name === "index.html") name = "app.html";
      if (!STATIC_FILES.has(name)) {
        sendJson(res, 404, { error: "资源不存在" });
        return;
      }
      let content = fs.readFileSync(path.join(PAGE_ROOT, name));
      if (name === "app.html") {
        const inject = `<script>window.__PAGE_KEY__=${JSON.stringify(pageKey)};</script>`;
        content = Buffer.from(content.toString("utf8").replace("</head>", `${inject}</head>`), "utf8");
      }
      res.writeHead(200, {
        "content-type": MIME[path.extname(name)] || "application/octet-stream",
        "content-length": content.length,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy":
          "default-src 'self'; connect-src 'self' http://127.0.0.1:* http://localhost:*; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' http://wails.localhost http://wails.localhost:* http://127.0.0.1:* http://localhost:*",
      });
      res.end(req.method === "HEAD" ? undefined : content);
      return;
    }
    sendJson(res, 405, { error: "请求方法不被允许" });
  }

  const server = http.createServer((req, res) => {
    res.setHeader(MARKER_HEADER, "1");
    handle(req, res).catch((error) => {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      sendJson(res, status, { error: errorText(error) });
    });
  });
  server.requestTimeout = SERVICE_LIMITS.requestTimeoutMs;
  server.headersTimeout = SERVICE_LIMITS.headersTimeoutMs;

  await listenLocal(server, port);

  armTimer();

  let closePromise = null;
  return {
    server,
    port: server.address().port,
    key: pageKey,
    stateFile,
    state: () => state,
    view: getView,
    runNow: (trigger = "manual") => {
      if (currentRun) return currentRun;
      currentRun = executeRun(trigger).finally(() => {
        currentRun = null;
        armTimer();
      });
      return currentRun;
    },
    close: () => {
      if (closePromise) return closePromise;
      closed = true;
      clearTimer();
      closePromise = new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
      return closePromise;
    },
  };
}

export { initialState, loadStateFile, saveStateFile };
