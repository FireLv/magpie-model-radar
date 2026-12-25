import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildSnapshot, pruneHistory, startModelRadarService } from "../src/service.js";
import { normalizeSettings, validateSettingsPatch } from "../src/settings.js";
import { probeModel, probeModelCodex } from "../src/probe.js";
import { readClientShapes } from "../src/magpie-data.js";
import { pluginCliRef } from "../src/magpie-cli.js";
import {
  availabilityChanges,
  barkUrl,
  buildAvailabilityMessage,
  dingTalkSignedUrl,
  formatPushTime,
  isNotifyTarget,
  notificationTitle,
  normalizeNotifySettings,
  sendBark,
  sendDingTalk,
} from "../src/notify.js";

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

test("page: availability filter starts with 全部 then 成功; provider filter is a dropdown", () => {
  const html = fs.readFileSync(new URL("../page/app.html", import.meta.url), "utf8");
  const order = [...html.matchAll(/data-status-filter="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ["all", "available", "failed", "none"]);
  assert.ok(html.includes('id="provider-filter"'));
  assert.ok(html.includes('<option value="all">全部供应商</option>'));
  const js = fs.readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  assert.match(js, /view\.provider/);
  assert.match(js, /r\.pid === view\.provider/);
  assert.match(js, /\$\("provider-filter"\)\.addEventListener\("change"/);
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

test("notify: title template, channels and linked provider/model selection", () => {
  assert.equal(notificationTitle("AgentRouter", "GPT-6.2 Astra", "unavailable"), "AgentRouter站的GPT-6.2 Astra模型关停了");
  assert.equal(notificationTitle("AgentRouter", "GPT-6.2 Astra", "available"), "AgentRouter站的GPT-6.2 Astra模型等您来蹬");
  assert.equal(formatPushTime("2026-12-25T16:03:07.989Z"), "2026-12-26 00:03:07");
  const m = buildAvailabilityMessage({
    modelName: "GPT-6.2 Astra", modelId: "gpt-6.2-astra", providerName: "AgentRouter", providerId: "agentrouter",
    from: "unavailable", to: "available", checkedAt: "2026-12-25T16:03:07.989Z",
    sites: [{ name: "AgentRouter", available: true }, { name: "轻享AI", available: false }],
  });
  assert.equal(m.title, "AgentRouter站的GPT-6.2 Astra模型等您来蹬");
  assert.equal(m.body, "GPT-6.2 Astra模型变为可用，时间为2026-12-26 00:03:07\n该模型的所有站点可用性：\nAgentRouter站  可用\n轻享AI站  不可用");
  const n = normalizeNotifySettings({
    enabled: true,
    channels: ["bark", "dingtalk", "bogus", "bark"],
    dingtalk: { webhook: " https://example.test/hook ", secret: " SECabc " },
    bark: { token: " TOKEN " },
    providers: ["agentrouter", "agentrouter"],
    models: ["GPT-6.2-Astra", "gpt-6.2-astra", " GPT-6.2-Sol "],
  });
  assert.deepEqual(n.channels, ["bark", "dingtalk"]);
  assert.equal(n.dingtalk.webhook, "https://example.test/hook");
  assert.equal(n.dingtalk.secret, "SECabc");
  assert.equal(n.bark.token, "TOKEN");
  assert.deepEqual(n.providers, ["agentrouter"]);
  assert.deepEqual(n.models, ["GPT-6.2-Astra", "GPT-6.2-Sol"]);
  assert.equal(isNotifyTarget(n, "agentrouter", "gpt-6.2-astra"), true);
  assert.equal(isNotifyTarget(n, "agentrouter", "gpt-6.2-sol"), true);
  assert.equal(isNotifyTarget(n, "agentrouter", "nope"), false);
  assert.equal(isNotifyTarget(n, "other", "gpt-6.2-astra"), false);
  const migrated = normalizeNotifySettings({ targets: { p: ["A", "a", "B"] } });
  assert.deepEqual(migrated.providers, ["p"]);
  assert.deepEqual(migrated.models, ["A", "B"]);
  assert.ok(validateSettingsPatch({ notify: { channels: ["nope"] } }).some((x) => x.includes("未知通知渠道")));
  assert.deepEqual(normalizeSettings(null).notify.channels, []);
});

test("notify: availabilityChanges ignores the first baseline and only watches selected targets", () => {
  const previous = { "p/GPT-X": { state: "available" }, "q/x": { state: "available" }, "p/same": { state: "available" } };
  const current = { "p/GPT-X": { state: "unavailable" }, "q/x": { state: "unavailable" }, "p/same": { state: "available" }, "p/new": { state: "available" } };
  const changes = availabilityChanges(previous, current, { providers: ["p"], models: ["gpt-x"] });
  assert.deepEqual(changes, [{ key: "p/GPT-X", from: "available", to: "unavailable" }]);
  assert.deepEqual(availabilityChanges({}, current, { providers: ["p"], models: ["gpt-x"] }), []);
});

test("notify: DingTalk signs the webhook and posts a text message", async () => {
  const url = new URL(dingTalkSignedUrl("https://oapi.dingtalk.com/robot/send?access_token=abc", "SECtest", 1700000000000));
  const expected = createHmac("sha256", "SECtest").update("1700000000000\nSECtest").digest("base64");
  assert.equal(url.searchParams.get("timestamp"), "1700000000000");
  assert.equal(url.searchParams.get("sign"), expected);
  assert.equal(url.searchParams.get("access_token"), "abc");

  let captured = null;
  const res = await sendDingTalk({ webhook: "https://oapi.dingtalk.com/robot/send?access_token=abc", secret: "SECtest" },
    { title: "AgentRouter站的GPT-6.2 Astra模型关停了", body: "body" },
    async (target, init) => { captured = { target, init }; return { ok: true, status: 200, text: async () => JSON.stringify({ errcode: 0, errmsg: "ok" }) }; });
  assert.equal(res.ok, true);
  assert.match(captured.target, /timestamp=\d+&sign=/);
  const body = JSON.parse(captured.init.body);
  assert.equal(body.msgtype, "text");
  assert.match(body.text.content, /AgentRouter站的GPT-6\.2 Astra模型关停了/);
});

test("notify: Bark follows xtuis.cn (#instruction) wx push endpoint and needs only the token", async () => {
  const url = new URL(barkUrl("2J5EP7zf7OIZMFzvyGoASSIKW", { title: "T", body: "B" }));
  assert.equal(url.origin, "https://wx.xtuis.cn");
  assert.equal(url.pathname, "/2J5EP7zf7OIZMFzvyGoASSIKW.send");
  assert.equal(url.searchParams.get("text"), "T");
  assert.equal(url.searchParams.get("desp"), "B");
  assert.equal(url.searchParams.get("token"), null);
  let captured = null;
  const res = await sendBark({ token: "2J5EP7zf7OIZMFzvyGoASSIKW" }, { title: "T", body: "B" },
    async (target, init) => { captured = { target, init }; return { ok: true, status: 200, text: async () => JSON.stringify({ msg_id: "wx_1" }) }; });
  assert.equal(res.ok, true);
  assert.equal(res.msgId, "wx_1");
  assert.equal(captured.init.method, "GET");
  assert.match(captured.target, /wx\.xtuis\.cn\/2J5EP7zf7OIZMFzvyGoASSIKW\.send\?text=T&desp=B$/);
});

test("service: availability change pushes to the selected channel and logs the contract title", async () => {
  const dir = tempDir();
  const stateFile = path.join(dir, "state.json");
  fs.writeFileSync(stateFile, JSON.stringify({
    settings: {
      providers: ["agentrouter"], auto: false, probe: true, probeScope: "chosen", refreshModels: false, timeoutMs: 20000, concurrency: 1,
      notify: { enabled: true, channels: ["bark"], dingtalk: { webhook: "", secret: "" }, bark: { token: "TOKEN" }, providers: ["agentrouter"], models: ["GPT-6.2-ASTRA"] },
    },
    snapshots: {}, availability: {}, lastRun: null, history: [],
  }));
  let probeState = "unavailable";
  const calls = [];
  const service = await startModelRadarService({
    port: 0, stateFile,
    readCatalog: () => fakeCatalog([{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", selected: true, context: null, output: null }]).all(),
    refreshProvider: async () => {},
    runProbe: async () => ({ state: probeState, httpStatus: 200, latencyMs: 1, message: "" }),
    notifyFetch: async (url) => { calls.push(String(url)); return { ok: true, status: 200, text: async () => "{}" }; },
  });
  await service.runNow("manual"); // first baseline: no push
  assert.equal(calls.length, 0);
  await service.runNow("manual"); // same state: no push
  assert.equal(calls.length, 0);
  probeState = "available";
  await service.runNow("manual");
  assert.equal(calls.length, 1);
  const url = new URL(calls[0]);
  assert.equal(url.searchParams.get("text"), "AgentRouter站的GPT-6.2 Astra模型等您来蹬");
  assert.match(url.searchParams.get("desp"), /^GPT-6\.2 Astra模型变为可用，时间为\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\n该模型的所有站点可用性：\nAgentRouter站  可用$/);
  const log = service.view().notifyLog;
  assert.equal(log.at(-1).title, "AgentRouter站的GPT-6.2 Astra模型等您来蹬");
  assert.equal(log.at(-1).results[0].ok, true);
  await service.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("service: /api/notify/test uses the form's channel settings and returns the sample message", async () => {
  const dir = tempDir();
  const stateFile = path.join(dir, "state.json");
  fs.writeFileSync(stateFile, JSON.stringify({
    settings: {}, snapshots: { agentrouter: { models: [{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra" }] } }, availability: {},
  }));
  const service = await startModelRadarService({
    port: 0, stateFile,
    readCatalog: () => fakeCatalog().all(),
    notifyFetch: async (url) => { assert.match(String(url), /wx\.xtuis\.cn\/TOKEN\.send/); return { ok: true, status: 200, text: async () => "{}" }; },
  });
  const base = `http://127.0.0.1:${service.port}`;
  const html = await (await fetch(`${base}/app.html`)).text();
  const key = JSON.parse(html.match(/__PAGE_KEY__=("([^"]+)")/)[1]);
  const headers = { "content-type": "application/json", "x-model-radar-key": key };
  const res = await fetch(`${base}/api/notify/test`, { method: "POST", headers, body: JSON.stringify({
    channel: "bark", notify: { enabled: true, channels: ["bark"], bark: { token: "TOKEN" }, providers: ["agentrouter"], models: ["gpt-6.2-astra"] },
  }) });
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.message.title, "AgentRouter站的GPT-6.2 Astra模型等您来蹬");
  assert.equal((await fetch(`${base}/api/notify/test`, { method: "POST", headers, body: JSON.stringify({ channel: "nope" }) })).status, 400);
  await service.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("page: notification controls exist and the idle label says 等待下次运行", () => {
  const html = fs.readFileSync(new URL("../page/app.html", import.meta.url), "utf8");
  assert.match(html, /id="running-pill"[^>]*>等待下次运行</);
  for (const id of ["notify-enabled", "notify-channel-dingtalk", "notify-channel-bark", "notify-dingtalk-webhook", "notify-dingtalk-secret", "notify-bark-token", "notify-provider-select", "notify-model-select", "notify-provider-options", "notify-model-options"]) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  const js = fs.readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  assert.match(js, /toLowerCase\(\)/);
  assert.match(js, /data-notify-provider-option/);
  assert.match(js, /data-notify-model-option/);
});

test("page: four-tab layout with the requested tab names and panels", () => {
  const html = fs.readFileSync(new URL("../page/app.html", import.meta.url), "utf8");
  const tabs = [...html.matchAll(/data-tab="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tabs, ["models", "notify", "probe", "history"]);
  assert.match(html, />最新模型可用性</);
  assert.match(html, />可用性变更通知<span id="notify-tab-count"/);
  assert.match(html, />雷达探测设置</);
  assert.match(html, />运行记录</);
  for (const id of ["panel-models", "panel-notify", "panel-probe", "panel-history"]) assert.ok(html.includes(`id="${id}"`), id);
  assert.match(html, /id="panel-models"[^>]*>[\s\S]*id="panel-notify"[^>]*hidden[\s\S]*id="panel-probe"[^>]*hidden[\s\S]*id="panel-history"[^>]*hidden/);
  const js = fs.readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  assert.match(js, /function activateMainTab/);
  assert.match(js, /panel\.hidden = panel\.id !== `panel-\$\{name\}`/);
});

test("page: history tab shows last 7 days with pagination defaulting to 20 per page", () => {
  const html = fs.readFileSync(new URL("../page/app.html", import.meta.url), "utf8");
  assert.match(html, /id="history-page-size"/);
  assert.match(html, /<option value="20" selected>20<\/option>/);
  for (const id of ["history", "history-page-info", "history-prev", "history-next"]) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(!/id="panel-models"[^>]*>[\s\S]*history-card[\s\S]*?<\/div>\s*<div id="panel-notify"/.test(html));
  const js = fs.readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  assert.match(js, /const HISTORY_WINDOW_MS = 7 \* 24 \* 60 \* 60 \* 1000/);
  assert.match(js, /const historyView = \{ page: 1, pageSize: 20 \}/);
  assert.match(js, /function recentHistory\(\)/);
  assert.match(js, /class="history-table"/);
  assert.match(js, /slice\(\(historyView\.page - 1\) \* size/);
});

test("history: pruneHistory keeps last 7 days only and no longer caps at 20", () => {
  const now = Date.parse("2026-12-25T16:00:00.000Z");
  const old = new Date(now - 7 * 24 * 60 * 60 * 1000 - 1).toISOString();
  const edge = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
  const recent = Array.from({ length: 25 }, (_, i) => ({ startedAt: new Date(now - i * 60000).toISOString(), finishedAt: new Date(now - i * 60000).toISOString() }));
  const out = pruneHistory([{ startedAt: old, finishedAt: old }, ...recent, { startedAt: edge, finishedAt: edge }], now);
  assert.equal(out.length, 26);
  assert.ok(out.every((x) => Date.parse(x.finishedAt) >= now - 7 * 24 * 60 * 60 * 1000));
});

test("page: notification scope is a linked, grouped multi-select checkbox dropdown", () => {
  const html = fs.readFileSync(new URL("../page/app.html", import.meta.url), "utf8");
  assert.match(html, /id="notify-provider-trigger"[^>]*aria-haspopup="listbox"/);
  assert.match(html, /id="notify-model-trigger"[^>]*aria-haspopup="listbox"/);
  assert.match(html, /id="notify-provider-panel"[^>]*aria-multiselectable="true"/);
  assert.match(html, /id="notify-model-panel"[^>]*aria-multiselectable="true"/);
  const js = fs.readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  assert.match(js, /function notifyModelChoices\(\)/);
  assert.match(js, /function pruneNotifyModels\(\)/);
  assert.match(js, /\["openai", "OpenAI"\], \["gemini", "Gemini"\], \["cn", "国模"\], \["other", "其他"\]/);
  assert.match(js, /new Map\(\)/);
  assert.match(html, /id="notify-provider-select-all"/);
  assert.match(html, /id="notify-provider-clear-all"/);
  assert.match(js, /data-notify-group-select-all/);
  assert.match(js, /data-notify-group-clear/);
  assert.match(js, /multi-option-source/);
});
