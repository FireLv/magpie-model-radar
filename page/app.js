(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const stateLabel = { available: "可用", rate_limited: "限流", blocked: "被拒", unavailable: "不可用", unknown: "未知" };
  const ui = { data: null, pending: new Set(), dirty: false, loading: false, saveBusy: false };
  // 列表筛选/排序是页面视图状态：默认只看成功；按名称默认倒序，按供应商默认正序。
  const view = { status: "available", category: "all", sortField: "name", sortDir: "desc", showAllProviders: false };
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
    ui.dirty = false;
    $("dirty-note").textContent = "设置已保存";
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
    };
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

    const statusCounts = { available: 0, failed: 0, none: 0, all: allRows.length };
    for (const r of allRows) {
      const st = r.a?.state;
      if (!st) statusCounts.none++;
      else if (st === "available") statusCounts.available++;
      else statusCounts.failed++;
    }
    // 分类后面的数字跟着上面的可用性筛选走（默认「成功」时只统计成功的）。
    const statusMatched = allRows.filter((r) => {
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

    const visible = allRows.filter((r) => {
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

    $("filter-summary").textContent = `显示 ${visible.length} / ${allRows.length} 个模型 · 可用性：${view.status === "available" ? "成功" : view.status === "failed" ? "失败" : view.status === "none" ? "未探测" : "全部"} · 分类：${CATEGORY_LABEL[view.category]} · 排序：${view.sortField === "name" ? "按名称" : "按供应商"}${view.sortDir === "desc" ? "倒序" : "正序"}`;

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

  function renderHistory() {
    const h = ui.data?.history || [];
    if (!h.length) { $("history").innerHTML = '<p class="empty">暂无记录。</p>'; return; }
    $("history").innerHTML = [...h].reverse().slice(0, 12).map((r) => {
      const s = r.summary || {};
      return `<div class="row"><span>${fmtTime(r.finishedAt)}</span><span>${r.trigger === "timer" ? "定时" : "手动"}</span><span>${r.outcome === "ok" ? "完成" : r.outcome === "partial" ? "部分" : "失败"}</span><span>模型 ${s.models ?? 0}</span><span>可用 ${s.available ?? 0}</span><span>限流 ${s.rate_limited ?? 0}</span><span>不可用 ${(s.blocked ?? 0) + (s.unavailable ?? 0)}</span></div>`;
    }).join("");
  }

  function renderStatus() {
    const data = ui.data;
    if (!data) return;
    const versionMatch = /^model-radar@(.+)$/.exec(String(data.build || ""));
    $("version").textContent = versionMatch ? `v${versionMatch[1]}` : (data.build || "版本未知");
    const pill = $("running-pill");
    if (data.running) { pill.textContent = "运行中…"; pill.className = "pill pill-run"; }
    else { pill.textContent = "待机"; pill.className = "pill pill-quiet"; }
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
    $("save").onclick = async () => {
      if (ui.saveBusy) return;
      ui.saveBusy = true;
      $("action-msg").textContent = "保存中…";
      try {
        await api("api/settings", { method: "POST", body: JSON.stringify(readForm()) });
        ui.dirty = false;
        $("dirty-note").textContent = "设置已保存";
        $("action-msg").textContent = "已保存";
        await load();
        toast("设置已保存");
      } catch (error) {
        $("action-msg").textContent = `保存失败：${error.message || error}`;
      } finally { ui.saveBusy = false; }
    };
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
  load().then(() => {
    const loop = async () => {
      await load();
      setTimeout(loop, ui.data?.running ? 800 : 5000);
    };
    setTimeout(loop, ui.data?.running ? 800 : 5000);
  });
})();
