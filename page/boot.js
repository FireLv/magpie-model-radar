(() => {
  "use strict";

  const status = document.getElementById("msg");
  const retry = document.getElementById("boot-retry");
  const progress = document.querySelector(".bar");
  const theme = new URLSearchParams(location.search).get("theme") || "auto";
  let navigationStarted = false;
  let lastTarget = null;

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function serviceTarget() {
    const magpie = window.magpie;
    let options = {};
    try {
      options = await Promise.race([magpie?.options?.get?.(), wait(1500).then(() => ({}))]) || {};
    } catch {
      // Keep the declared default port when options cannot be read.
    }
    const configuredPort = Number(options.port);
    const port = Number.isInteger(configuredPort) && configuredPort > 0 && configuredPort <= 65535
      ? configuredPort
      : 18791;
    const service = typeof magpie?.service === "string" ? magpie.service : "";
    const base = service
      ? new URL(service, location.href)
      : new URL(`http://127.0.0.1:${port}/`);
    if (!base.pathname.endsWith("/")) base.pathname += "/";
    const target = new URL("app.html", base);
    target.searchParams.set("theme", theme);
    return target;
  }

  function showRetry(target) {
    status.textContent = "本地服务尚未就绪，请稍后重试。";
    if (progress) progress.hidden = true;
    retry.hidden = false;
    retry.onclick = async () => {
      retry.hidden = true;
      status.textContent = "正在重新连接…";
      const destination = target || lastTarget || await serviceTarget();
      lastTarget = destination;
      location.replace(destination.href);
    };
  }

  async function boot() {
    if (navigationStarted) return;
    navigationStarted = true;
    let target;
    try {
      if (window.magpie?.ready) await Promise.race([window.magpie.ready, wait(1500)]);
      target = await serviceTarget();
    } catch {
      target = new URL("http://127.0.0.1:18791/app.html");
      target.searchParams.set("theme", theme);
    }
    lastTarget = target;
    location.replace(target.href);
  }

  retry.hidden = true;
  boot().catch(() => showRetry(lastTarget));
})();
