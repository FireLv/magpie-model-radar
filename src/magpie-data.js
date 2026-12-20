// Read Magpie's local provider files without copying any credential.
// providers.json carries API keys in plain text; only the whitelisted,
// secret-free fields below leave this module.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_GATEWAY = "http://127.0.0.1:3425";

/** MAGPIE_ADDR -> the gateway URL; a plain host:port gets http://. */
export function gatewayBase(env = process.env) {
  const addr = typeof env.MAGPIE_ADDR === "string" ? env.MAGPIE_ADDR.trim().replace(/\/+$/, "") : "";
  if (!addr) return DEFAULT_GATEWAY;
  return /^https?:\/\//i.test(addr) ? addr : `http://${addr}`;
}

function rooted(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && path.isAbsolute(trimmed) ? trimmed : null;
}

/** Magpie config and cache directories, following its XDG-based defaults. */
export function magpieDirs(env = process.env) {
  const configRoot = rooted(env.XDG_CONFIG_HOME) ?? path.join(os.homedir(), ".config");
  const cacheRoot = rooted(env.XDG_CACHE_HOME) ?? path.join(os.homedir(), ".cache");
  const config = rooted(env.MAGPIE_CONFIG_DIR) ?? path.join(configRoot, "magpie");
  return {
    config,
    cache: path.join(cacheRoot, "magpie"),
  };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function cleanShapeHeaderValue(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const first = value.find((entry) => typeof entry === "string");
    return typeof first === "string" ? first : null;
  }
  return null;
}

/**
 * The codex-shaped request headers Magpie captured from a real Codex client.
 * They are what a relay's "official client only" gate looks at. Only the
 * codex block is read, and its values stay in memory (never returned to the
 * page or written to state).
 */
export function readClientShapes({ configDir } = {}) {
  const dir = configDir || magpieDirs().config;
  const raw = readJson(path.join(dir, "client-shapes.json"));
  const block = raw && typeof raw === "object" ? raw.codex : null;
  if (!block || typeof block !== "object" || Array.isArray(block)) return null;

  const headers = {};
  for (const [name, values] of Object.entries(block)) {
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) continue;
    if (/^(host|content-length|connection|transfer-encoding)$/i.test(name)) continue;
    const value = cleanShapeHeaderValue(values);
    if (typeof value === "string" && value.length <= 8192) headers[name] = value;
  }
  if (Object.keys(headers).length === 0) return null;

  let metadata = null;
  try {
    const metaRaw = raw["codex body"]?.Client_metadata;
    const metaText = Array.isArray(metaRaw) ? metaRaw[0] : metaRaw;
    if (typeof metaText === "string") metadata = JSON.parse(metaText);
  } catch { /* optional: the headers alone are what the gate looks at */ }
  return { headers, metadata };
}

function list(v) {
  return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
}

function countOrNull(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function normalizeModel(raw, chosen) {
  if (typeof raw === "string") {
    return {
      id: raw,
      name: raw,
      selected: chosen.has(raw),
      context: null,
      output: null,
      reasoning: null,
      released: null,
    };
  }
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" ? raw.id : "";
  if (!id) return null;
  const efforts = list(raw.efforts);
  return {
    id,
    name: typeof raw.name === "string" && raw.name ? raw.name : id,
    selected: chosen.has(id),
    context: countOrNull(raw.context),
    output: countOrNull(raw.output),
    reasoning: efforts.length ? efforts : null,
    released: typeof raw.released === "string" ? raw.released : null,
  };
}

/**
 * Merge providers.json (the user's configured providers and chosen models)
 * with providers-state.json (the full list last fetched from the vendor).
 * Returns secret-free, UI-shaped data only.
 */
export function readProviderCatalog({ configDir, cacheDir } = {}) {
  const directories = { ...magpieDirs(), ...(configDir ? { config: configDir } : {}), ...(cacheDir ? { cache: cacheDir } : {}) };
  const configFile = path.join(directories.config, "providers.json");
  const stateFile = path.join(directories.cache, "providers-state.json");
  const config = readJson(configFile);
  const state = readJson(stateFile);
  const warnings = [];
  if (!config) warnings.push("读不到 Magpie 的 providers.json");
  if (!state) warnings.push("读不到 providers-state.json（还没有模型列表缓存）");

  const configProviders = Array.isArray(config?.providers) ? config.providers : [];
  const stateList = Array.isArray(state?.providers?.providers) ? state.providers.providers : [];
  const stateById = new Map(stateList.filter((p) => p && typeof p.id === "string").map((p) => [p.id, p]));

  const out = new Map();
  for (const raw of configProviders) {
    if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id) continue;
    const chosen = list(raw.models);
    const chosenSet = new Set(chosen);
    const st = stateById.get(raw.id);
    const all = Array.isArray(st?.models) ? st.models : [...chosen];
    const models = all.map((m) => normalizeModel(m, chosenSet)).filter(Boolean);
    out.set(raw.id, {
      id: raw.id,
      name: typeof raw.name === "string" && raw.name ? raw.name : raw.id,
      off: raw.off === true,
      hidden: raw.hidden === true,
      baseAPI: typeof raw.baseAPI === "string" ? raw.baseAPI : null,
      codexAsSent: raw.codexAsSent === true,
      ready: st ? st.ready === true : null,
      fetchedAt: typeof st?.fetched === "string" ? st.fetched : null,
      modelCount: models.length,
      chosenCount: chosen.length,
      models,
    });
  }
  // Providers only in the cached state file (rare) still belong in the picker.
  for (const st of stateList) {
    if (!st || typeof st.id !== "string" || out.has(st.id)) continue;
    const chosen = list(st.chosen);
    const chosenSet = new Set(chosen);
    const models = (Array.isArray(st.models) ? st.models : []).map((m) => normalizeModel(m, chosenSet)).filter(Boolean);
    out.set(st.id, {
      id: st.id,
      name: typeof st.name === "string" && st.name ? st.name : st.id,
      off: st.off === true,
      hidden: st.hidden === true,
      baseAPI: typeof st.baseAPI === "string" ? st.baseAPI : null,
      codexAsSent: false,
      ready: st.ready === true,
      fetchedAt: typeof st.fetched === "string" ? st.fetched : null,
      modelCount: models.length,
      chosenCount: chosen.length,
      models,
    });
  }

  const providers = [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
  return { ok: warnings.length === 0, warnings, providers };
}

/**
 * Full model list for one provider from the cached providers-state.json.
 * Used by the scanner (models carry only fields safe to show).
 */
export function providerModelsFromCatalog(catalog, providerId) {
  const p = catalog?.providers?.find((x) => x.id === providerId);
  return p ? p.models : null;
}
