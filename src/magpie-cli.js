// Invoke the local magpie CLI to refresh one provider's vendor model list.
// `magpie provider refresh <id>` is the same action as the app's "Fetch models".
import { execFile } from "node:child_process";
import fs from "node:fs";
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
