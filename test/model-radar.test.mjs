import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildSnapshot, startModelRadarService } from "../src/service.js";
import { normalizeSettings, validateSettingsPatch } from "../src/settings.js";
import { probeModel, probeModelCodex } from "../src/probe.js";
import { readClientShapes } from "../src/magpie-data.js";
import { pluginCliRef } from "../src/magpie-cli.js";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "magpie-model-radar-"));
}

function fakeCatalog(agentrouterModels = [
  { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", selected: true, context: 922000, output: 128000, reasoning: ["low", "high"], released: "2026-11-17" },
  { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", selected: true, context: 922000, output: 128000, reasoning: null, released: null },
]) {
  return {
    provider: {
      id: "agentrouter",
      name: "AgentRouter",
      off: false,
      ready: true,
      fetchedAt: "2026-12-16T00:00:00.000Z",
      modelCount: agentrouterModels.length,
      chosenCount: agentrouterModels.filter((m) => m.selected).length,
      models: agentrouterModels,
    },
    all() {
      return { ok: true, warnings: [], providers: [this.provider] };
    },
  };
}

test("settings: default and normalisation", () => {
  const d = normalizeSettings(undefined);
  assert.equal(d.intervalMinutes, 30);
  assert.equal(d.probe, true);
  assert.equal(d.probeScope, "chosen");
  assert.deepEqual(d.providers, []);
  const n = normalizeSettings({ providers: ["agentrouter", "agentrouter", " x "], intervalMinutes: 99999, probe: false });
  assert.deepEqual(n.providers, ["agentrouter", "x"]);
  assert.equal(n.intervalMinutes, 1440);
  assert.equal(n.probe, false);
  assert.deepEqual(validateSettingsPatch({ intervalMinutes: 0 }), ["intervalMinutes 必须在 1–1440 之间"]);
  assert.deepEqual(validateSettingsPatch({ probeScope: "nope" }), ["probeScope 只能是 chosen 或 all"]);
});

test("buildSnapshot: first run is a baseline, then added and removed show up", () => {
  const first = buildSnapshot(null, [{ id: "a" }, { id: "b" }], "2026-01-01T00:00:00.000Z", null);
  assert.deepEqual(first.added, []);
  assert.deepEqual(first.removed, []);
  const second = buildSnapshot(first, [{ id: "b" }, { id: "c" }], "2026-01-01T00:30:00.000Z", null);
  assert.deepEqual(second.added, ["c"]);
  assert.deepEqual(second.removed, ["a"]);
});

test("page style: model table has centered header, cell borders and zebra rows", () => {
  const css = fs.readFileSync(new URL("../page/style.css", import.meta.url), "utf8");
  assert.match(css, /th \{[^}]*text-align:\s*center/);
  assert.match(css, /td \{[^}]*text-align:\s*center/);
  assert.match(css, /th \{[^}]*border:\s*1px solid var\(--line\)/);
  assert.match(css, /td \{[^}]*border:\s*1px solid var\(--line\)/);
  assert.match(css, /tbody tr:nth-child\(even\) td \{ background: var\(--row-alt\)/);
  assert.match(css, /--row-alt:/);
});

test("probeModel: classifies 2xx / 429 / 401 / 500 / timeout", async () => {
  const mk = (status, body = "{}") => ({ ok: status >= 200 && status < 300, status, text: async () => body });
  assert.equal((await probeModel("p/m", { fetchImpl: async () => mk(200, "{}") })).state, "available");
  assert.equal((await probeModel("p/m", { fetchImpl: async () => mk(429, '{"error":{"message":"slow down"}}') })).state, "rate_limited");
  assert.equal((await probeModel("p/m", { fetchImpl: async () => mk(401, "{}") })).state, "blocked");
  assert.equal((await probeModel("p/m", { fetchImpl: async () => mk(500, "boom") })).state, "unavailable");
  const e = new Error("timeout");
  e.name = "TimeoutError";
  assert.equal((await probeModel("p/m", { fetchImpl: async () => { throw e; } })).state, "unknown");
});

test("probeModelCodex: uses the responses stream and its terminal events decide availability", async () => {
  const mk = (status, text) => ({ ok: status >= 200 && status < 300, status, text: async () => text });
  const sse = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  let captured = null;
  const ok = await probeModelCodex("xingchiapi/gpt-6.3-astra", {
    codexHeaders: { "User-Agent": "Codex Desktop/0.174.0", Originator: "Codex Desktop" },
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return mk(200, sse({ type: "response.created" }) + sse({ type: "response.completed", response: { status: "completed" } }));
    },
  });
  assert.equal(ok.state, "available");
  assert.match(captured.url, /\/v1\/responses$/);
  const sentBody = JSON.parse(captured.init.body);
  assert.equal(sentBody.stream, true);
  assert.equal(Array.isArray(sentBody.tools) && sentBody.tools.length > 0, true);
  assert.equal(captured.init.headers["User-Agent"], "Codex Desktop/0.174.0");
  assert.equal(captured.init.headers.Originator, "Codex Desktop");

  const failed = await probeModelCodex("p/m", {
    fetchImpl: async () => mk(200, sse({ type: "response.failed", response: { error: { code: "server_error", message: "Service temporarily unavailable" } } })),
  });
  assert.equal(failed.state, "unavailable");
  assert.match(failed.message, /Service temporarily unavailable/);

  const blocked = await probeModelCodex("p/m", {
    fetchImpl: async () => mk(200, sse({ type: "response.failed", response: { error: { code: "client_not_allowed", message: "official client only" } } })),
  });
  assert.equal(blocked.state, "blocked");

  const noEnd = await probeModelCodex("p/m", { fetchImpl: async () => mk(200, "") });
  assert.equal(noEnd.state, "unknown");
});

test("readClientShapes: reads only the codex header block from client-shapes.json", () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, "client-shapes.json"), JSON.stringify({
    codex: { "User-Agent": ["Codex Desktop/0.174.0"], Originator: ["Codex Desktop"], Host: ["evil"] },
    "codex body": { Client_metadata: ['{"session_id":"s1"}'] },
    "claude-code": { "User-Agent": ["claude-cli"] },
  }));
  const shape = readClientShapes({ configDir: dir });
  assert.deepEqual(shape.headers, { "User-Agent": "Codex Desktop/0.174.0", Originator: "Codex Desktop" });
  assert.deepEqual(shape.metadata, { session_id: "s1" });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("service: token, settings, snapshot and availability round trip", async () => {
  const dir = tempDir();
  const stateFile = path.join(dir, "state.json");
  const cat = fakeCatalog();
  let current = cat.all();
  let refreshCalls = [];
  const service = await startModelRadarService({
    port: 0,
    stateFile,
    readCatalog: () => current,
    refreshProvider: async (id) => { refreshCalls.push(id); return { ok: true }; },
    runProbe: async (key) => ({ state: key.endsWith("sol") ? "unavailable" : "available", httpStatus: 200, latencyMs: 5, message: "" }),
  });

  assert.equal(service.port > 0, true);
  const base = `http://127.0.0.1:${service.port}`;
  assert.equal((await fetch(`${base}/api/state`)).status, 401);

  const html = await (await fetch(`${base}/app.html`)).text();
  const match = html.match(/__PAGE_KEY__=("([^"]+)")/);
  assert.ok(match, "app.html injects page key");
  assert.match(html, /id="version"/);
  assert.match(html, /id="probe-dialog"/);
  const key = JSON.parse(match[1]);
  const headers = { "content-type": "application/json", "x-model-radar-key": key };

  const state0 = await (await fetch(`${base}/api/state`, { headers })).json();
  assert.equal(state0.providers[0].id, "agentrouter");
  assert.equal(state0.settings.providers.length, 0);

  const settingsRes = await fetch(`${base}/api/settings`, {
    method: "POST", headers, body: JSON.stringify({ ...state0.settings, providers: ["agentrouter"], intervalMinutes: 5 }),
  });
  assert.equal(settingsRes.status, 200);
  const afterSettings = await (await fetch(`${base}/api/state`, { headers })).json();
  assert.deepEqual(afterSettings.settings.providers, ["agentrouter"]);
  assert.equal(afterSettings.settings.intervalMinutes, 5);
  assert.equal(afterSettings.nextRunAt != null, true);

  await service.runNow("manual");
  const afterRun = await (await fetch(`${base}/api/state`, { headers })).json();
  assert.equal(afterRun.lastRun.outcome, "ok");
  assert.equal(afterRun.snapshots.agentrouter.models.length, 2);
  assert.deepEqual(afterRun.snapshots.agentrouter.added, []);
  assert.equal(afterRun.availability["agentrouter/gpt-6.2-astra"].state, "available");
  assert.equal(afterRun.availability["agentrouter/gpt-6.2-sol"].state, "unavailable");
  assert.equal(refreshCalls.length, 1);
  assert.equal(fs.existsSync(stateFile), true);

  // Second scan: a new model appears; added is reported and only that one is marked.
  current = fakeCatalog([
    ...cat.provider.models,
    { id: "gpt-6.3-new", name: "GPT-6.3 New", selected: false, context: null, output: null, reasoning: null, released: null },
  ]).all();
  await service.runNow("manual");
  const afterSecond = await (await fetch(`${base}/api/state`, { headers })).json();
  assert.deepEqual(afterSecond.snapshots.agentrouter.added, ["gpt-6.3-new"]);
  assert.deepEqual(afterSecond.snapshots.agentrouter.removed, []);

  await service.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("service: codexAsSent provider uses the Codex-shaped probe with at least 60s timeout", async () => {
  const dir = tempDir();
  const stateFile = path.join(dir, "state.json");
  fs.writeFileSync(stateFile, JSON.stringify({
    settings: { providers: ["xingchiapi"], auto: false, probe: true, probeScope: "chosen", refreshModels: false, timeoutMs: 20000, concurrency: 1 },
    snapshots: {}, availability: {}, lastRun: null, history: [],
  }));
  const catalog = () => ({
    ok: true,
    warnings: [],
    providers: [{
      id: "xingchiapi", name: "星驰API", off: false, ready: true, fetchedAt: null,
      codexAsSent: true, baseAPI: "responses", modelCount: 1, chosenCount: 1,
      models: [{ id: "gpt-6.3-astra", name: "GPT-6.3 Astra", selected: true, context: null, output: null, reasoning: null, released: null }],
    }],
  });
  const calls = [];
  const service = await startModelRadarService({
    port: 0,
    stateFile,
    readCatalog: catalog,
    refreshProvider: async () => {},
    readCodexShape: () => ({ headers: { "User-Agent": "Codex Desktop/0.174.0" }, metadata: null }),
    runProbe: async () => { calls.push(["chat"]); return { state: "blocked", httpStatus: 403, latencyMs: 1, message: "chat probe" }; },
    runCodexProbe: async (key, cfg) => {
      calls.push(["codex", key, cfg.timeoutMs, cfg.codexHeaders["User-Agent"]]);
      return { state: "available", httpStatus: 200, latencyMs: 1, message: "" };
    },
  });
  await service.runNow("manual");
  assert.deepEqual(calls, [["codex", "xingchiapi/gpt-6.3-astra", 60000, "Codex Desktop/0.174.0"]]);
  assert.equal(service.view().availability["xingchiapi/gpt-6.3-astra"].state, "available");
  await service.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("service: /api/probe probes one model and returns a dialog-ready result", async () => {
  const dir = tempDir();
  const stateFile = path.join(dir, "state.json");
  fs.writeFileSync(stateFile, JSON.stringify({
    settings: { providers: ["agentrouter"], auto: false, probe: true, probeScope: "chosen", refreshModels: false, timeoutMs: 20000, concurrency: 1 },
    snapshots: { agentrouter: { models: [{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", selected: true, context: 922000, output: 128000 }] } },
    availability: {}, lastRun: null, history: [],
  }));
  const calls = [];
  const service = await startModelRadarService({
    port: 0,
    stateFile,
    readCatalog: () => fakeCatalog().all(),
    runProbe: async (key) => {
      calls.push(key);
      return { state: "available", httpStatus: 200, latencyMs: 12, message: "" };
    },
  });
  const base = `http://127.0.0.1:${service.port}`;
  const html = await (await fetch(`${base}/app.html`)).text();
  const key = JSON.parse(html.match(/__PAGE_KEY__=("([^"]+)")/)[1]);
  const headers = { "content-type": "application/json", "x-model-radar-key": key };

  const res = await fetch(`${base}/api/probe`, { method: "POST", headers, body: JSON.stringify({ key: "agentrouter/gpt-6.2-astra" }) });
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.model.name, "GPT-6.2 Astra");
  assert.equal(payload.result.state, "available");
  assert.ok(payload.result.checkedAt);
  assert.deepEqual(calls, ["agentrouter/gpt-6.2-astra"]);
  assert.equal(service.view().availability["agentrouter/gpt-6.2-astra"].state, "available");

  const bad = await fetch(`${base}/api/probe`, { method: "POST", headers, body: JSON.stringify({ key: "agentrouter/nope" }) });
  assert.equal(bad.status, 404);
  const missing = await fetch(`${base}/api/probe`, { method: "POST", headers, body: JSON.stringify({}) });
  assert.equal(missing.status, 400);

  await service.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("service: waits past the old 5s window for a slow-closing port", async () => {
  const dir = tempDir();
  const stateFile = path.join(dir, "state.json");
  const catalog = () => ({ ok: true, warnings: [], providers: [] });
  const first = await startModelRadarService({ port: 0, stateFile, readCatalog: catalog });
  const port = first.port;
  // 0.1.9 failed after 5s in exactly this shape; 0.1.10 keeps retrying for 20s.
  setTimeout(() => { void first.close(); }, 5500);
  const second = await startModelRadarService({ port, stateFile, readCatalog: catalog });
  assert.equal(second.port, port);
  await second.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("reload: waits for the old /_health to disappear before plugin on", () => {
  const src = fs.readFileSync(new URL("../src/magpie-cli.js", import.meta.url), "utf8");
  assert.match(src, /\+ "\/_health"/);
  assert.match(src, /const deadline = Date\.now\(\) \+ 30000/);
  assert.doesNotMatch(src, /setTimeout\(resolve, 1200\)/);
});

test("reload: addresses a github: install by package name, not its node_modules path", () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "magpie-model-radar" }));
  assert.equal(pluginCliRef(dir), "magpie-model-radar");
  assert.equal(pluginCliRef(path.join(dir, "missing")), path.join(dir, "missing"));
  const src = fs.readFileSync(new URL("../src/magpie-cli.js", import.meta.url), "utf8");
  assert.match(src, /options\.pluginRef \|\| pluginCliRef\(pluginRoot\)/);
  assert.match(src, /JSON\.stringify\(\[cli, pluginRef, port\]\)/);
  fs.rmSync(dir, { recursive: true, force: true });
});
