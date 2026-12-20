// Invoke the local magpie CLI to refresh one provider's vendor model list.
// `magpie provider refresh <id>` is the same action as the app's "Fetch models".
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Find a usable `magpie` CLI; an explicit MAGPIE_CLI path always wins. */
export function findMagpieCli(env = process.env) {
  const explicit = typeof env.MAGPIE_CLI === "string" ? env.MAGPIE_CLI.trim() : "";
  if (explicit && isFile(explicit)) return explicit;
  const names = process.platform === "win32" ? ["magpie.com", "magpie.exe", "magpie"] : ["magpie"];
  const pathValue = env.PATH || env.Path || "";
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isFile(candidate)) return candidate;
    }
  }
  const nearby = [
    path.join(process.cwd(), ...(process.platform === "win32" ? ["magpie.com"] : ["magpie"])),
    path.join(path.dirname(process.execPath), ...(process.platform === "win32" ? ["magpie.com"] : ["magpie"])),
  ];
  for (const candidate of nearby) if (isFile(candidate)) return candidate;
  return null;
}

export function refreshProviderModels(providerId, options = {}) {
  const { cliPath, timeoutMs = 90_000 } = options;
  const cli = cliPath || findMagpieCli();
  if (!cli) return Promise.reject(new Error("找不到 magpie CLI（可设置 MAGPIE_CLI_PATH）"));
  return new Promise((resolve, reject) => {
    execFile(
      cli,
      ["provider", "refresh", providerId],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr || stdout || error.message || "").trim().split(/\r?\n/)[0] || error.message;
          reject(new Error(String(detail).slice(0, 300)));
          return;
        }
        const first = String(stdout || "").trim().split(/\r?\n/)[0] || "已刷新";
        resolve({ ok: true, summary: first.slice(0, 300) });
      },
    );
  });
}

/**
 * 页面上的「刷新到最新版」= 插件 停用 → 启用（Magpie 重载插件宿主）。
 *
 * 必须在独立进程里做两步：停用会结束当前插件宿主，宿主里剩下的定时器
 * 和 await 都不会再跑；所以把 off → 等 1.2 秒 → on 写进一个脱离父进程的
 * 小脚本（detached）后立即返回。
 */
/**
 * Magpie 的 plugin on/off 对 github:owner/repo 安装只认包名（或 github: spec），
 * 不认 node_modules 下的安装目录路径；本地路径安装则两者都认。
 * 统一用 package.json 的包名，两种安装方式都能寻址。
 */
export function pluginCliRef(pluginRoot) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(pluginRoot, "package.json"), "utf8"));
    if (typeof parsed?.name === "string" && parsed.name.trim()) return parsed.name.trim();
  } catch { /* fall back to the root path */ }
  return pluginRoot;
}

export function schedulePluginReload(pluginRoot, options = {}) {
  const cli = options.cliPath || findMagpieCli();
  if (!cli) return { ok: false, error: "找不到 magpie CLI（可设置 MAGPIE_CLI_PATH）" };
  const pluginRef = options.pluginRef || pluginCliRef(pluginRoot);
  const n = Number(options.port);
  const port = Number.isInteger(n) && n > 0 && n <= 65535 ? n : 18791;
  const scriptPath = path.join(os.tmpdir(), `magpie-model-radar-reload-${process.pid}-${Date.now()}.mjs`);
  const source = [
    'import { execFileSync } from "node:child_process";',
    'import { unlinkSync } from "node:fs";',
    'const [cli, ref, port] = JSON.parse(Buffer.from(process.argv[2], "base64").toString("utf8"));',
    'try { execFileSync(cli, ["plugin", "off", ref], { stdio: "ignore", windowsHide: true, timeout: 60000 }); } catch {}',
    'const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));',
    'const health = "http://127.0.0.1:" + port + "/_health";',
    'const deadline = Date.now() + 30000;',
    'for (;;) {',
    '  try { const r = await fetch(health, { signal: AbortSignal.timeout(500) }); await r.text(); } catch { break; }',
    '  if (Date.now() >= deadline) break;',
    '  await sleep(200);',
    '}',
    'await sleep(200);',
    'try { execFileSync(cli, ["plugin", "on", ref], { stdio: "ignore", windowsHide: true, timeout: 60000 }); } catch {}',
    'try { unlinkSync(process.argv[1]); } catch {}',
  ].join("\n");
  try {
    fs.writeFileSync(scriptPath, source, "utf8");
    const payload = Buffer.from(JSON.stringify([cli, pluginRef, port]), "utf8").toString("base64");
    if (process.platform !== "win32") {
      const child = spawn(process.execPath, [scriptPath, payload], { detached: true, stdio: "ignore" });
      child.unref();
      return { ok: true, reloading: true };
    }
    const commandLine = `"${process.execPath}" "${scriptPath}" ${payload}`;
    const ps = "Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$env:MMR_MODEL_RADAR_RELOAD_CMD} | ForEach-Object { $_.ReturnValue }";
    const systemRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
    const powerShell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const out = execFileSync(powerShell, ["-NoProfile", "-NonInteractive", "-Command", ps], {
      timeout: 30000,
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, MMR_MODEL_RADAR_RELOAD_CMD: commandLine },
    });
    const code = String(out).trim().split(/\s+/).pop();
    if (code !== "0") return { ok: false, error: `WMI Win32_Process.Create ReturnValue=${code}` };
    return { ok: true, reloading: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
