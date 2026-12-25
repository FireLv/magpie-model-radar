(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const stateLabel = { available: "可用", rate_limited: "限流", blocked: "被拒", unavailable: "不可用", unknown: "未知" };
  const ui = { data: null, pending: new Set(), dirty: false, loading: false, saveBusy: false, notifyProviders: [], notifyModels: [], tab: "models" };
  // 列表筛选/排序是页面视图状态：默认只看成功；按名称默认倒序，按供应商默认正序。
  const view = { status: "available", category: "all", provider: "all", sortField: "name", sortDir: "desc", showAllProviders: false };
  const historyView = { page: 1, pageSize: 20 };
  const CATEGORY_LABEL = { all: "全部", openai: "OpenAI", anthropic: "Anthropic", gemini: "Gemini", cn: "国模", other: "其他" };
  const nameCollator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

  function applyTheme() {
    const theme = new URLSearchParams(location.search).get("theme") || "auto";
    if (theme === "dark" || (theme === "auto" && matchMedia && matchMedia("(prefers-color-scheme: dark)").matches)) {
      document.documentElement.dataset.theme = "dark";
    } else if (theme === "light") {
      document.documentElement.dataset.theme = "light";
    }
  }

  const MAIN_TABS = ["models", "notify", "probe", "history"];

  function activateMainTab(name) {
    if (!MAIN_TABS.includes(name)) name = "models";
    ui.tab = name;
    for (const btn of document.querySelectorAll(".main-tab")) {
      const active = btn.dataset.tab === name;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
      btn.tabIndex = active ? 0 : -1;
    }
    for (const panel of document.querySelectorAll(".tab-panel")) {
      panel.hidden = panel.id !== `panel-${name}`;
    }
  }

  function fmtTime(value) {
    if (!value) return "—";
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return String(value);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function fmtNumber(n) {
    return typeof n === "number" ? n.toLocaleString("en-US") : "—";
  }

  function shortNote(value, max = 10) {
    const chars = Array.from(String(value ?? ""));
    return chars.length > max ? `${chars.slice(0, max).join("")}...` : chars.join("");
  }

  function timeShort(value) {
    return fmtTime(value);
  }

  async function api(path, init) {
    const res = await fetch(path, {
      ...init,
      headers: { "content-type": "application/json", "x-model-radar-key": window.__PAGE_KEY__ || "", ...(init && init.headers ? init.headers : {}) },
    });
    let payload = null;
    try { payload = await res.json(); } catch { /* ignore */ }
    if (!res.ok) {
      if (res.status === 401 && !new URLSearchParams(location.search).has("auth-reload")) {
        const url = new URL(location.href);
        url.searchParams.set("auth-reload", "1");
        location.replace(url.href);
        throw new Error("页面密钥已刷新，正在重新加载…");
      }
      throw new Error(payload?.error || `HTTP ${res.status}`);
    }
    return payload;
  }

  function hydrateForm(s) {
    $("interval").value = s.intervalMinutes;
    $("probe-scope").value = s.probeScope;
    $("timeout").value = s.timeoutMs;
    $("concurrency").value = s.concurrency;
    $("auto").checked = s.auto === true;
    $("probe").checked = s.probe === true;
    $("refresh").checked = s.refreshModels === true;
    hydrateNotify(s.notify);
    ui.dirty = false;
    $("dirty-note").textContent = "设置已保存";
  }

  function hydrateNotify(n) {
    const src = n && typeof n === "object" ? n : {};
    $("notify-enabled").checked = src.enabled === true;
    const channels = Array.isArray(src.channels) ? src.channels : [];
    $("notify-channel-dingtalk").checked = channels.includes("dingtalk");
    $("notify-channel-bark").checked = channels.includes("bark");
    $("notify-dingtalk-webhook").value = src.dingtalk?.webhook || "";
    $("notify-dingtalk-secret").value = src.dingtalk?.secret || "";
    $("notify-bark-token").value = src.bark?.token || "";
    let providers = Array.isArray(src.providers) ? src.providers.filter((x) => typeof x === "string").slice() : null;
    let models = Array.isArray(src.models) ? src.models.filter((x) => typeof x === "string").slice() : null;
    if (providers === null && models === null && src.targets && typeof src.targets === "object" && !Array.isArray(src.targets)) {
      providers = Object.keys(src.targets);
      models = Object.values(src.targets).flat().filter((x) => typeof x === "string");
    }
    ui.notifyProviders = [...new Set(providers || [])];
    ui.notifyModels = [...new Set(models || [])];
  }

  function readNotify() {
    const channels = [];
    if ($("notify-channel-dingtalk").checked) channels.push("dingtalk");
    if ($("notify-channel-bark").checked) channels.push("bark");
    return {
      enabled: $("notify-enabled").checked,
      channels,
      dingtalk: { webhook: $("notify-dingtalk-webhook").value.trim(), secret: $("notify-dingtalk-secret").value.trim() },
      bark: { token: $("notify-bark-token").value.trim() },
      providers: [...ui.notifyProviders],
      models: [...ui.notifyModels],
    };
  }

  function readForm() {
    return {
      providers: [...ui.pending],
      intervalMinutes: Number($("interval").value),
      probeScope: $("probe-scope").value,
      timeoutMs: Number($("timeout").value),
      concurrency: Number($("concurrency").value),
      auto: $("auto").checked,
      probe: $("probe").checked,
      refreshModels: $("refresh").checked,
      notify: readNotify(),
    };
  }

  function notifyProviderChoices() {
    const map = new Map();
    for (const p of ui.data?.providers || []) {
      map.set(p.id, { id: p.id, name: p.name || p.id, modelCount: p.modelCount ?? 0 });
    }
    for (const pid of Object.keys(ui.data?.snapshots || {})) {
      if (!map.has(pid)) map.set(pid, { id: pid, name: pid, modelCount: (ui.data.snapshots[pid]?.models || []).length });
    }
    for (const pid of ui.notifyProviders || []) {
      if (!map.has(pid)) map.set(pid, { id: pid, name: pid, modelCount: 0 });
    }
    return [...map.values()].sort((a, b) => nameCollator.compare(a.name, b.name));
  }

  function notifyModelChoices() {
    const map = new Map();
    for (const pid of ui.notifyProviders) {
      for (const m of ui.data?.snapshots?.[pid]?.models || []) {
        const key = String(m.id).toLowerCase();
        const item = map.get(key);
        if (!item) map.set(key, { id: m.id, name: m.name || m.id, providers: [pid] });
        else if (!item.providers.includes(pid)) item.providers.push(pid);
      }
    }
    return [...map.values()];
  }

  function notifyGroupFor(m) {
    const cat = modelCategory(m);
    if (cat === "openai") return "openai";
    if (cat === "gemini") return "gemini";
    if (cat === "cn") return "cn";
    return "other";
  }

  function renderNotifyProviderOptions() {
    const box = $("notify-provider-options");
    if (!box) return;
    const q = String($("notify-provider-search").value || "").trim().toLowerCase();
    const list = notifyProviderChoices().filter((p) => !q || `${p.name} ${p.id}`.toLowerCase().includes(q));
    if (!list.length) { box.innerHTML = '<p class="multi-empty">没有匹配的供应商</p>'; return; }
    box.innerHTML = list.map((p) => `<label class="multi-option"><input type="checkbox" data-notify-provider-option="${esc(p.id)}" ${ui.notifyProviders.includes(p.id) ? "checked" : ""}><span class="multi-option-name">${esc(p.name)}</span><span class="multi-option-id">${esc(p.id)}</span><span class="multi-option-count">${esc(p.modelCount)} 个模型</span></label>`).join("");
  }

  function renderNotifyModelOptions() {
    const box = $("notify-model-options");
    if (!box) return;
    if (!ui.notifyProviders.length) { box.innerHTML = '<p class="multi-empty">请先选择监控供应商</p>'; return; }
    const q = String($("notify-model-search").value || "").trim().toLowerCase();
    const list = notifyModelChoices().filter((m) => !q || `${m.name} ${m.id}`.toLowerCase().includes(q));
    if (!list.length) { box.innerHTML = '<p class="multi-empty">没有匹配的模型</p>'; return; }
    const groups = [["openai", "OpenAI"], ["gemini", "Gemini"], ["cn", "国模"], ["other", "其他"]];
    let html = "";
    for (const [cat, label] of groups) {
      const entries = list.filter((m) => notifyGroupFor(m) === cat).sort((a, b) => nameCollator.compare(a.name || a.id, b.name || b.id));
      if (!entries.length) continue;
      html += `<div class="multi-group" data-notify-group="${cat}"><div class="multi-group-head"><span class="multi-group-label">${label}</span><span class="multi-group-actions"><button type="button" class="link-btn" data-notify-group-select-all="${cat}">全选</button><button type="button" class="link-btn" data-notify-group-clear="${cat}">清空</button></span></div>` +
        entries.map((m) => `<label class="multi-option"><input type="checkbox" data-notify-model-option="${esc(m.id)}" ${ui.notifyModels.some((x) => String(x).toLowerCase() === String(m.id).toLowerCase()) ? "checked" : ""}><span class="multi-option-name">${esc(m.name)}</span><span class="multi-option-id">${esc(m.id)}</span><span class="multi-option-source">来自 ${esc(m.providers.map(notifyProviderName).join("、"))}</span></label>`).join("") +
        "</div>";
    }
    box.innerHTML = html || '<p class="multi-empty">没有匹配的模型</p>';
  }

  function notifyProviderName(pid) {
    return notifyProviderChoices().find((p) => p.id === pid)?.name || pid;
  }

  function renderNotifySelects() {
    if (!ui.data) return;
    const pv = $("notify-provider-value");
    if (pv) {
      pv.innerHTML = ui.notifyProviders.length
        ? ui.notifyProviders.slice(0, 3).map((pid) => `<span class="multi-tag">${esc(notifyProviderName(pid))}<span class="multi-tag-x" data-remove-notify-provider="${esc(pid)}" role="button" aria-label="移除">×</span></span>`).join("") + (ui.notifyProviders.length > 3 ? `<span class="multi-tag multi-tag-more">+${ui.notifyProviders.length - 3}</span>` : "")
        : '<span class="multi-placeholder">请选择供应商</span>';
    }
    const mv = $("notify-model-value");
    if (mv) {
      if (!ui.notifyProviders.length) mv.innerHTML = '<span class="multi-placeholder">请先选择供应商</span>';
      else if (!ui.notifyModels.length) mv.innerHTML = '<span class="multi-placeholder">请选择模型（可多选）</span>';
      else mv.innerHTML = ui.notifyModels.slice(0, 2).map((mid) => `<span class="multi-tag">${esc(mid)}<span class="multi-tag-x" data-remove-notify-model="${esc(mid)}" role="button" aria-label="移除">×</span></span>`).join("") + (ui.notifyModels.length > 2 ? `<span class="multi-tag multi-tag-more">+${ui.notifyModels.length - 2}</span>` : "");
    }
    const count = $("notify-target-count");
    if (count) count.textContent = `已选 ${ui.notifyProviders.length} 个供应商 · ${ui.notifyModels.length} 个模型（去重）`;
    const tabCount = $("notify-tab-count");
    if (tabCount) tabCount.textContent = ui.notifyModels.length ? String(ui.notifyModels.length) : "";
    renderNotifyProviderOptions();
    renderNotifyModelOptions();
  }

  function pruneNotifyModels() {
    const allowed = new Set(notifyModelChoices().map((m) => String(m.id).toLowerCase()));
    ui.notifyModels = ui.notifyModels.filter((mid) => allowed.has(String(mid).toLowerCase()));
  }

  function closeNotifyPanels(except) {
    for (const name of ["provider", "model"]) {
      if (name === except) continue;
      const panel = $(`notify-${name}-panel`);
      const trigger = $(`notify-${name}-trigger`);
      if (panel) panel.hidden = true;
      if (trigger) trigger.setAttribute("aria-expanded", "false");
    }
  }

  function toggleNotifyPanel(name) {
    const panel = $(`notify-${name}-panel`);
    const trigger = $(`notify-${name}-trigger`);
    if (!panel) return;
    const willOpen = panel.hidden;
    closeNotifyPanels(name);
    panel.hidden = !willOpen;
    trigger.setAttribute("aria-expanded", String(willOpen));
    if (willOpen) {
      const search = $(`notify-${name}-search`);
      if (search) { search.value = ""; setTimeout(() => search.focus(), 0); }
      if (name === "provider") renderNotifyProviderOptions(); else renderNotifyModelOptions();
    }
  }

  function renderNotifyLog() {
    const log = ui.data?.notifyLog || [];
    const el = $("notify-log");
    if (!el) return;
    if (!log.length) { el.innerHTML = ""; return; }
    el.innerHTML = `<p class="hint">最近推送</p>` + [...log].slice(-3).reverse().map((entry) => {
      const results = (entry.results || []).map((r) => `${r.channel === "bark" ? "Bark" : "钉钉"}${r.ok ? " 成功" : ` 失败${r.error ? `：${esc(r.error)}` : ""}`}`).join(" · ");
      return `<div class="notify-log-row">${esc(fmtTime(entry.at))}${entry.test ? " · 模拟" : ""} · ${esc(entry.title || "")}${results ? ` · ${esc(results)}` : ""}</div>`;
    }).join("");
  }

  function renderProviders() {
    if (!ui.data) return;
    const allProviders = ui.data.providers || [];
    const providers = view.showAllProviders ? allProviders : allProviders.filter((p) => !p.off);
    $("show-all-providers").checked = view.showAllProviders;
    $("providers-empty").hidden = providers.length > 0;
    $("providers-empty").textContent = allProviders.length ? "没有已启用的供应商，勾选「显示全部」查看全部。" : "没有可选的供应商。";
    $("providers").innerHTML = providers.map((p) => {
      const selected = ui.pending.has(p.id);
      const meta = [
        `${p.modelCount} 个模型`,
        `已启用 ${p.chosenCount}`,
        p.fetchedAt ? `抓取于 ${timeShort(p.fetchedAt)}` : "尚无模型列表",
        p.off ? "已停用" : "",
      ].filter(Boolean).join(" · ");
      return `<label class="provider-option ${selected ? "selected" : ""} ${p.off ? "off" : ""}">
        <div class="line1"><input type="checkbox" data-provider="${esc(p.id)}" ${selected ? "checked" : ""}>
          <span class="name">${esc(p.name || p.id)}</span><span class="id">${esc(p.id)}</span></div>
        <div class="meta">${esc(meta)}</div>
      </label>`;
    }).join("");
  }

  function currentRows() {
    const data = ui.data;
    const rows = [];
    for (const pid of data.settings.providers) {
      const snapshot = data.snapshots?.[pid];
      if (!snapshot || !Array.isArray(snapshot.models)) continue;
      const providerName = (data.providers || []).find((x) => x.id === pid)?.name || pid;
      for (const m of snapshot.models) {
        rows.push({
          pid,
          providerName,
          m,
          key: `${pid}/${m.id}`,
          a: data.availability?.[`${pid}/${m.id}`] || null,
          cat: modelCategory(m),
          isNew: Array.isArray(snapshot.added) && snapshot.added.includes(m.id),
        });
      }
    }
    return rows;
  }

  function providerFilterOptions(rows) {
    const names = new Map();
    for (const r of rows) if (!names.has(r.pid)) names.set(r.pid, r.providerName);
    for (const pid of ui.data?.settings?.providers || []) {
      if (!names.has(pid)) names.set(pid, (ui.data?.providers || []).find((p) => p.id === pid)?.name || pid);
    }
    return [...names].map(([id, name]) => ({ id, name })).sort((a, b) => String(a.name).localeCompare(String(b.name), "zh-CN", { numeric: true }));
  }

  function renderProviderFilter(rows) {
    const select = $("provider-filter");
    const options = providerFilterOptions(rows);
    if (view.provider !== "all" && !options.some((o) => o.id === view.provider)) view.provider = "all";
    const signature = JSON.stringify(options);
    if (select.dataset.signature !== signature) {
      select.innerHTML = '<option value="all">全部供应商</option>' + options.map((o) => `<option value="${esc(o.id)}">${esc(o.name)}</option>`).join("");
      select.dataset.signature = signature;
    }
    select.value = view.provider;
  }

  function modelCategory(m) {
    const text = `${m.name || ""} ${m.id || ""}`.toLowerCase();
    if (text.includes("gpt")) return "openai";
    if (text.includes("claude")) return "anthropic";
    if (text.includes("gemini")) return "gemini";
    if (/(deepseek|minimax|kimi|moonshot|qwen|qwq|glm|zhipu|豆包|doubao|hunyuan|ernie|mimo|xiaomi|baichuan|sensenv|longcat|internlm|step[- ]?5|hy\d|seed[- ]?\d)/i.test(text)) return "cn";
    return "other";
  }

  function countStates(rows) {
    const c = { available: 0, rate_limited: 0, blocked: 0, unavailable: 0, unknown: 0, none: 0 };
    for (const r of rows) c[r.a?.state ?? "none"] = (c[r.a?.state ?? "none"] || 0) + 1;
    return c;
  }

  function renderSummary(rows) {
    const data = ui.data;
    if (!data.lastRun) {
      $("last-run").textContent = "还没有运行记录。选好供应商后按「保存设置」，再按「立即运行一次」。";
      return;
    }
    const s = data.lastRun.summary || {};
    const probeText = (s.probed ?? 0) > 0
      ? `探测 ${s.probed} · 可用 ${s.available ?? 0} · 限流 ${s.rate_limited ?? 0} · 不可用 ${(s.blocked ?? 0) + (s.unavailable ?? 0)} · 未知 ${s.unknown ?? 0}`
      : "未探测";
    $("last-run").textContent = `上次运行 ${fmtTime(data.lastRun.finishedAt)} · ${data.lastRun.outcome === "ok" ? "完成" : data.lastRun.outcome === "partial" ? "部分完成" : "失败"} · `
      + `模型 ${s.models ?? 0} · ${probeText}`;
  }

  function renderResults() {
    const data = ui.data;
    if (!data) return;
    const allRows = currentRows();
    renderSummary(allRows);
    renderProviderFilter(allRows);
    const providerRows = view.provider === "all" ? allRows : allRows.filter((r) => r.pid === view.provider);

    const statusCounts = { available: 0, failed: 0, none: 0, all: providerRows.length };
    for (const r of providerRows) {
      const st = r.a?.state;
      if (!st) statusCounts.none++;
      else if (st === "available") statusCounts.available++;
      else statusCounts.failed++;
    }
    // 分类后面的数字跟着上面的可用性筛选和供应商筛选走（默认「成功」时只统计成功的）。
    const statusMatched = providerRows.filter((r) => {
      const st = r.a?.state;
      if (view.status === "available") return st === "available";
      if (view.status === "failed") return !!st && st !== "available";
      if (view.status === "none") return !st;
      return true;
    });
    const catCounts = { all: statusMatched.length, openai: 0, anthropic: 0, gemini: 0, cn: 0, other: 0 };
    for (const r of statusMatched) catCounts[r.cat] = (catCounts[r.cat] || 0) + 1;
    for (const btn of document.querySelectorAll("[data-status-filter]")) {
      const f = btn.dataset.statusFilter;
      btn.classList.toggle("active", f === view.status);
      btn.setAttribute("aria-pressed", f === view.status ? "true" : "false");
      btn.textContent = `${btn.dataset.label} ${statusCounts[f] ?? ""}`.trim();
    }
    for (const btn of document.querySelectorAll("[data-category-filter]")) {
      const f = btn.dataset.categoryFilter;
      btn.classList.toggle("active", f === view.category);
      btn.setAttribute("aria-pressed", f === view.category ? "true" : "false");
      btn.textContent = `${btn.dataset.label} ${catCounts[f] ?? ""}`.trim();
    }
    $("sort-field").value = view.sortField;
    $("sort-dir").textContent = view.sortDir === "desc" ? "倒序 ↓" : "正序 ↑";

    const visible = providerRows.filter((r) => {
      const st = r.a?.state;
      if (view.status === "available" && st !== "available") return false;
      if (view.status === "failed" && (!st || st === "available")) return false;
      if (view.status === "none" && st) return false;
      if (view.category !== "all" && r.cat !== view.category) return false;
      return true;
    });
    visible.sort((a, b) => {
      let d;
      if (view.sortField === "provider") {
        d = String(a.providerName).localeCompare(String(b.providerName), "zh-CN", { numeric: true });
        if (d === 0) d = nameCollator.compare(String(a.m.name || a.m.id), String(b.m.name || b.m.id));
      } else {
        d = nameCollator.compare(String(a.m.name || a.m.id), String(b.m.name || b.m.id));
      }
      if (d === 0) d = a.pid.localeCompare(b.pid);
      return view.sortDir === "desc" ? -d : d;
    });

    const providerText = view.provider === "all" ? "全部" : (providerFilterOptions(allRows).find((o) => o.id === view.provider)?.name || view.provider);
    $("filter-summary").textContent = `显示 ${visible.length} / ${allRows.length} 个模型 · 可用性：${view.status === "available" ? "成功" : view.status === "failed" ? "失败" : view.status === "none" ? "未探测" : "全部"} · 分类：${CATEGORY_LABEL[view.category]} · 供应商：${providerText} · 排序：${view.sortField === "name" ? "按名称" : "按供应商"}${view.sortDir === "desc" ? "倒序" : "正序"}`;

    if (allRows.length === 0) {
      $("results").innerHTML = '<p class="empty">还没有结果。选择供应商并运行后，这里会显示模型与可用性。</p>';
      return;
    }
    if (visible.length === 0) {
      $("results").innerHTML = '<p class="empty">当前筛选下没有模型。</p>';
      return;
    }

    $("results").innerHTML = `<table>
      <thead><tr><th>模型</th><th>分类</th><th>供应商</th><th>可用性</th><th>延迟</th><th>更新时间</th><th>说明</th><th>操作</th></tr></thead>
      <tbody>${visible.map(({ pid, providerName, cat, m, a, isNew, key }) => {
        const st = a?.state || "none";
        const label = stateLabel[st] || "未探测";
        const fullNote = a?.message || "";
        return `<tr>
          <td class="model-name"><span class="model-title">${esc(m.name || m.id)}</span>${m.selected ? ' <span class="badge">已启用</span>' : ""}${isNew ? ' <span class="badge badge-new">新</span>' : ""}<span class="mid">${esc(m.id)} ·</span><span class="mid">${fmtNumber(m.context)} ctx / ${fmtNumber(m.output)} out</span></td>
          <td><span class="badge">${esc(CATEGORY_LABEL[cat])}</span></td>
          <td>${esc(providerName)}<span class="mid">${esc(pid)}</span></td>
          <td><span class="st st-${esc(st)}">${label}</span></td>
          <td class="num">${a?.latencyMs != null ? `${a.latencyMs} ms` : "—"}</td>
          <td class="num">${a?.checkedAt ? fmtTime(a.checkedAt) : "—"}</td>
          <td class="note-cell"><span class="note-text" title="${esc(fullNote)}">${esc(shortNote(fullNote))}</span></td>
          <td class="ops-cell"><button type="button" class="btn btn-ghost probe-btn" data-probe-key="${esc(key)}">立即探测</button></td>
        </tr>`;
      }).join("")}</tbody></table>`;
  }

  const HISTORY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

  function recentHistory() {
    const nowMs = Date.parse(ui.data?.now || "") || Date.now();
    const cutoff = nowMs - HISTORY_WINDOW_MS;
    const list = Array.isArray(ui.data?.history) ? ui.data.history : [];
    return list.filter((r) => {
      const t = Date.parse(r?.startedAt || r?.finishedAt || "");
      return Number.isFinite(t) && t >= cutoff;
    }).sort((a, b) => (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0));
  }

  function fmtDuration(fromIso, toIso) {
    const ms = Date.parse(toIso) - Date.parse(fromIso);
    if (!Number.isFinite(ms) || ms < 0) return "—";
    const sec = Math.round(ms / 1000);
    return sec < 60 ? `${sec} 秒` : `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`;
  }

  function renderHistory() {
    const h = recentHistory();
    const size = Number(historyView.pageSize) || 20;
    const pages = Math.max(1, Math.ceil(h.length / size));
    if (historyView.page > pages) historyView.page = pages;
    if (historyView.page < 1) historyView.page = 1;
    const pageRows = h.slice((historyView.page - 1) * size, historyView.page * size);
    $("history").innerHTML = h.length === 0
      ? '<p class="empty">最近 7 天没有运行记录。</p>'
      : `<table class="history-table">
        <thead><tr><th>开始时间</th><th>结束时间</th><th>触发</th><th>结果</th><th>模型</th><th>已探测</th><th>可用</th><th>限流</th><th>被拒</th><th>不可用</th><th>未知</th><th>耗时</th></tr></thead>
        <tbody>${pageRows.map((r) => {
          const s = r.summary || {};
          const outcome = r.outcome === "ok" ? "完成" : r.outcome === "partial" ? "部分完成" : "失败";
          return `<tr><td class="num">${esc(fmtTime(r.startedAt))}</td><td class="num">${esc(fmtTime(r.finishedAt))}</td><td>${r.trigger === "timer" ? "定时" : r.trigger === "manual" ? "手动" : esc(r.trigger || "—")}</td><td>${outcome}</td><td class="num">${s.models ?? 0}</td><td class="num">${s.probed ?? 0}</td><td class="num">${s.available ?? 0}</td><td class="num">${s.rate_limited ?? 0}</td><td class="num">${s.blocked ?? 0}</td><td class="num">${s.unavailable ?? 0}</td><td class="num">${s.unknown ?? 0}</td><td class="num">${esc(fmtDuration(r.startedAt, r.finishedAt))}</td></tr>`;
        }).join("")}</tbody>
      </table>`;
    const info = $("history-page-info");
    if (info) info.textContent = `第 ${historyView.page} / ${pages} 页 · 共 ${h.length} 条`;
    const prev = $("history-prev");
    if (prev) prev.disabled = historyView.page <= 1;
    const next = $("history-next");
    if (next) next.disabled = historyView.page >= pages;
    const sel = $("history-page-size");
    if (sel) sel.value = String(size);
  }

  function renderStatus() {
    const data = ui.data;
    if (!data) return;
    const versionMatch = /^model-radar@(.+)$/.exec(String(data.build || ""));
    $("version").textContent = versionMatch ? `v${versionMatch[1]}` : (data.build || "版本未知");
    const pill = $("running-pill");
    if (data.running) { pill.textContent = "运行中…"; pill.className = "pill pill-run"; }
    else if (data.nextRunAt) { pill.textContent = "等待下次运行"; pill.className = "pill pill-quiet"; }
    else { pill.textContent = "定时未启用"; pill.className = "pill pill-quiet"; }
    $("next-run").textContent = data.nextRunAt ? `下次运行：${fmtTime(data.nextRunAt)}` : "定时未启用";
    const warnings = data.warnings || [];
    $("warnings").hidden = warnings.length === 0;
    $("warnings").textContent = warnings.join("；");
    document.querySelector("#run").disabled = !!data.running;
  }

  function render() {
    if (!ui.data) return;
    renderProviders();
    renderStatus();
    renderResults();
    renderHistory();
    renderNotifySelects();
    renderNotifyLog();
  }

  async function load() {
    if (ui.loading) return;
    ui.loading = true;
    try {
      const data = await api("api/state");
      if (!ui.data) {
        ui.pending = new Set(data.settings.providers || []);
        hydrateForm(data.settings);
      }
      const prevSettings = ui.data?.settings;
      ui.data = data;
      if (!ui.dirty && JSON.stringify(prevSettings || null) !== JSON.stringify(data.settings || null)) {
        ui.pending = new Set(data.settings.providers || []);
        hydrateForm(data.settings);
      }
      render();
    } catch (error) {
      $("warnings").hidden = false;
      $("warnings").textContent = `读取状态失败：${error.message || error}`;
    } finally {
      ui.loading = false;
    }
  }

  function markDirty() {
    ui.dirty = true;
    $("dirty-note").textContent = "有未保存的修改";
    $("notify-save-note").textContent = "有未保存的修改";
  }

  function toast(message) {
    const t = $("toast");
    t.textContent = message;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.hidden = true; }, 2600);
  }

  function showProbeDialog(payload) {
    const result = payload?.result || {};
    const st = result.state || "unknown";
    const label = stateLabel[st] || "未知";
    $("probe-dialog-title").textContent = `立即探测 · ${payload?.model?.name || payload?.model?.id || payload?.key || ""}`;
    $("probe-dialog-body").innerHTML = `
      <div class="probe-line"><span class="st st-${esc(st)}">${esc(label)}</span><span class="muted">HTTP ${esc(result.httpStatus ?? "—")}</span><span class="muted">${result.latencyMs != null ? `${esc(result.latencyMs)} ms` : "—"}</span><span class="muted">${esc(fmtTime(result.checkedAt))}</span></div>
      <div class="probe-meta">${esc(payload?.provider?.name || "")} · ${esc(payload?.model?.id || payload?.key || "")}</div>
      <div class="probe-message">${esc(result.message || "（无说明）")}</div>`;
    const dialog = $("probe-dialog");
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }

  function bind() {
    for (const btn of document.querySelectorAll(".main-tab")) {
      btn.addEventListener("click", () => activateMainTab(btn.dataset.tab));
    }
    document.querySelector(".main-tabs")?.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      const i = MAIN_TABS.indexOf(ui.tab);
      const next = MAIN_TABS[(i + (event.key === "ArrowRight" ? 1 : MAIN_TABS.length - 1)) % MAIN_TABS.length];
      activateMainTab(next);
      document.querySelector(`.main-tab[data-tab="${next}"]`)?.focus();
    });
    $("filterbar").addEventListener("click", (event) => {
      const status = event.target.closest("[data-status-filter]");
      if (status) { view.status = status.dataset.statusFilter; renderResults(); return; }
      const category = event.target.closest("[data-category-filter]");
      if (category) { view.category = category.dataset.categoryFilter; renderResults(); }
    });
    $("sort-field").addEventListener("change", () => {
      view.sortField = $("sort-field").value;
      view.sortDir = view.sortField === "name" ? "desc" : "asc";
      renderResults();
    });
    $("sort-dir").addEventListener("click", () => {
      view.sortDir = view.sortDir === "desc" ? "asc" : "desc";
      renderResults();
    });
    $("provider-filter").addEventListener("change", () => {
      view.provider = $("provider-filter").value;
      renderResults();
    });
    $("results").addEventListener("click", async (event) => {
      const btn = event.target.closest("[data-probe-key]");
      if (!btn || btn.disabled) return;
      const key = btn.dataset.probeKey;
      btn.disabled = true;
      btn.textContent = "探测中…";
      try {
        const payload = await api("api/probe", { method: "POST", body: JSON.stringify({ key }) });
        await load();
        showProbeDialog(payload);
      } catch (error) {
        toast(`探测失败：${error.message || error}`);
        btn.disabled = false;
        btn.textContent = "立即探测";
      }
    });
    $("probe-dialog-close").addEventListener("click", () => $("probe-dialog").close());
    $("probe-dialog").addEventListener("click", (event) => {
      if (event.target === $("probe-dialog")) $("probe-dialog").close();
    });
    $("reload-plugin").addEventListener("click", async () => {
      const btn = $("reload-plugin");
      if (btn.disabled) return;
      const beforeBuild = ui.data?.build || "";
      btn.disabled = true;
      btn.textContent = "正在重载…";
      $("action-msg").textContent = "正在重载插件（停用 → 启用）…";
      try {
        const r = await api("api/reload", { method: "POST", body: "{}" });
        if (!r.ok) throw new Error(r.error || "重载失败");
        let sawDown = false;
        const deadline = Date.now() + 60000;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          try {
            const res = await fetch("api/state", { headers: { "x-model-radar-key": window.__PAGE_KEY__ || "" } });
            if (res.ok) {
              const next = await res.json();
              if (sawDown || (next.build && next.build !== beforeBuild)) { location.reload(); return; }
            }
          } catch { sawDown = true; }
        }
        throw new Error("重载超时，请手动刷新页面");
      } catch (error) {
        $("action-msg").textContent = `刷新失败：${error.message || error}`;
        btn.disabled = false;
        btn.textContent = "刷新到最新版";
      }
    });
    $("providers").addEventListener("change", (event) => {
      const cb = event.target.closest("input[data-provider]");
      if (!cb) return;
      if (cb.checked) ui.pending.add(cb.dataset.provider); else ui.pending.delete(cb.dataset.provider);
      renderProviders(); markDirty();
    });
    for (const id of ["interval", "probe-scope", "timeout", "concurrency", "auto", "probe", "refresh"]) {
      $(id).addEventListener("input", markDirty);
      $(id).addEventListener("change", markDirty);
    }
    $("show-all-providers").addEventListener("change", () => { view.showAllProviders = $("show-all-providers").checked; renderProviders(); });
    $("select-all").onclick = () => { ui.pending = new Set((ui.data?.providers || []).filter((p) => view.showAllProviders || !p.off).map((p) => p.id)); renderProviders(); markDirty(); };
    $("clear-all").onclick = () => { ui.pending = new Set(); renderProviders(); markDirty(); };
    $("notify-provider-trigger").addEventListener("click", () => toggleNotifyPanel("provider"));
    $("notify-provider-select-all").addEventListener("click", () => { ui.notifyProviders = notifyProviderChoices().map((p) => p.id); pruneNotifyModels(); renderNotifySelects(); markDirty(); });
    $("notify-provider-clear-all").addEventListener("click", () => { ui.notifyProviders = []; pruneNotifyModels(); renderNotifySelects(); markDirty(); });
    $("notify-model-options").addEventListener("click", (event) => {
      const selectAll = event.target.closest("[data-notify-group-select-all]");
      if (selectAll) {
        const cat = selectAll.dataset.notifyGroupSelectAll;
        const have = new Set(ui.notifyModels.map((x) => String(x).toLowerCase()));
        for (const m of notifyModelChoices()) if (notifyGroupFor(m) === cat && !have.has(String(m.id).toLowerCase())) ui.notifyModels.push(m.id);
        renderNotifySelects(); markDirty(); return;
      }
      const clear = event.target.closest("[data-notify-group-clear]");
      if (clear) {
        const cat = clear.dataset.notifyGroupClear;
        const drop = new Set(notifyModelChoices().filter((m) => notifyGroupFor(m) === cat).map((m) => String(m.id).toLowerCase()));
        ui.notifyModels = ui.notifyModels.filter((x) => !drop.has(String(x).toLowerCase()));
        renderNotifySelects(); markDirty();
      }
    });
    $("notify-model-trigger").addEventListener("click", () => toggleNotifyPanel("model"));
    $("notify-provider-search").addEventListener("input", renderNotifyProviderOptions);
    $("notify-model-search").addEventListener("input", renderNotifyModelOptions);
    $("notify-provider-options").addEventListener("change", (event) => {
      const box = event.target.closest("input[data-notify-provider-option]");
      if (!box) return;
      const pid = box.dataset.notifyProviderOption;
      if (box.checked) { if (!ui.notifyProviders.includes(pid)) ui.notifyProviders.push(pid); }
      else ui.notifyProviders = ui.notifyProviders.filter((x) => x !== pid);
      pruneNotifyModels();
      renderNotifySelects();
      markDirty();
    });
    $("notify-model-options").addEventListener("change", (event) => {
      const box = event.target.closest("input[data-notify-model-option]");
      if (!box) return;
      const mid = box.dataset.notifyModelOption;
      const lower = String(mid).toLowerCase();
      if (box.checked) { if (!ui.notifyModels.some((x) => String(x).toLowerCase() === lower)) ui.notifyModels.push(mid); }
      else ui.notifyModels = ui.notifyModels.filter((x) => String(x).toLowerCase() !== lower);
      renderNotifySelects();
      markDirty();
    });
    $("notify-provider-value").addEventListener("click", (event) => {
      const remove = event.target.closest("[data-remove-notify-provider]");
      if (!remove) return;
      event.stopPropagation();
      ui.notifyProviders = ui.notifyProviders.filter((x) => x !== remove.dataset.removeNotifyProvider);
      pruneNotifyModels();
      renderNotifySelects();
      markDirty();
    });
    $("notify-model-value").addEventListener("click", (event) => {
      const remove = event.target.closest("[data-remove-notify-model]");
      if (!remove) return;
      event.stopPropagation();
      const lower = String(remove.dataset.removeNotifyModel).toLowerCase();
      ui.notifyModels = ui.notifyModels.filter((x) => String(x).toLowerCase() !== lower);
      renderNotifySelects();
      markDirty();
    });
    $("notify-targets-clear").onclick = () => { ui.notifyProviders = []; ui.notifyModels = []; renderNotifySelects(); markDirty(); };
    document.addEventListener("click", (event) => { if (!event.target.closest(".multi-select")) closeNotifyPanels(); });
    document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeNotifyPanels(); });
    for (const id of ["notify-enabled", "notify-channel-dingtalk", "notify-channel-bark", "notify-dingtalk-webhook", "notify-dingtalk-secret", "notify-bark-token"]) {
      $(id).addEventListener("input", markDirty);
      $(id).addEventListener("change", markDirty);
    }
    async function notifyTest(channel) {
      $("notify-msg").textContent = "正在模拟推送…";
      try {
        const payload = await api("api/notify/test", { method: "POST", body: JSON.stringify({ channel, notify: readNotify() }) });
        $("notify-msg").textContent = payload.ok
          ? `模拟推送成功：${payload.message?.title || ""}`
          : `模拟推送失败：${payload.result?.error || "未知错误"}`;
        await load();
        toast(payload.ok ? "模拟推送已发送" : `模拟推送失败：${payload.result?.error || "未知错误"}`);
      } catch (error) {
        $("notify-msg").textContent = `模拟推送失败：${error.message || error}`;
      }
    }
    $("notify-test-dingtalk").addEventListener("click", () => notifyTest("dingtalk"));
    $("notify-test-bark").addEventListener("click", () => notifyTest("bark"));
    $("history-page-size").addEventListener("change", () => { historyView.pageSize = Number($("history-page-size").value) || 20; historyView.page = 1; renderHistory(); });
    $("history-prev").addEventListener("click", () => { if (historyView.page > 1) { historyView.page -= 1; renderHistory(); } });
    $("history-next").addEventListener("click", () => { const pages = Math.max(1, Math.ceil(recentHistory().length / historyView.pageSize)); if (historyView.page < pages) { historyView.page += 1; renderHistory(); } });
    async function saveSettings() {
      if (ui.saveBusy) return;
      ui.saveBusy = true;
      $("action-msg").textContent = "保存中…";
      $("notify-save-note").textContent = "保存中…";
      try {
        await api("api/settings", { method: "POST", body: JSON.stringify(readForm()) });
        ui.dirty = false;
        $("dirty-note").textContent = "设置已保存";
        $("notify-save-note").textContent = "设置已保存";
        $("action-msg").textContent = "已保存";
        await load();
        toast("设置已保存");
      } catch (error) {
        $("action-msg").textContent = `保存失败：${error.message || error}`;
        $("notify-save-note").textContent = "保存失败";
      } finally { ui.saveBusy = false; }
    }
    $("save").onclick = saveSettings;
    $("save-notify").onclick = saveSettings;
    $("run").onclick = async () => {
      $("action-msg").textContent = "已开始运行…";
      try {
        const r = await api("api/run", { method: "POST", body: "{}" });
        $("action-msg").textContent = r.started ? "已开始运行…" : "已在运行中";
        await load();
      } catch (error) { $("action-msg").textContent = `运行失败：${error.message || error}`; }
    };
  }

  applyTheme();
  bind();
  activateMainTab("models");
  load().then(() => {
    const loop = async () => {
      await load();
      setTimeout(loop, ui.data?.running ? 800 : 5000);
    };
    setTimeout(loop, ui.data?.running ? 800 : 5000);
  });
})();
