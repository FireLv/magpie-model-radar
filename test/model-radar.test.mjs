import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildSnapshot, startModelRadarService } from "../src/service.js";
import { normalizeSettings, validateSettingsPatch } from "../src/settings.js";
import { probeModel } from "../src/probe.js";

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

test("service: waits for a just-closed port instead of failing with EADDRINUSE", async () => {
  const dir = tempDir();
  const stateFile = path.join(dir, "state.json");
  const catalog = () => ({ ok: true, warnings: [], providers: [] });
  const first = await startModelRadarService({ port: 0, stateFile, readCatalog: catalog });
  const port = first.port;
  setTimeout(() => { void first.close(); }, 200);
  const second = await startModelRadarService({ port, stateFile, readCatalog: catalog });
  assert.equal(second.port, port);
  await second.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
