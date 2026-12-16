import { DEFAULT_PORT, SERVICE_BUILD, startModelRadarService } from "./src/service.js";

// Magpie owns this Bun host process. Keep one service per port for its life;
// server() may be called more than once by the host while the page is open.
const started = new Map();

export default {
  id: "magpie-model-radar",
  server: async (_input = {}, options = {}) => {
    const value = Number(options.port);
    const port = Number.isInteger(value) && value > 0 && value < 65536 ? value : DEFAULT_PORT;
    let entry = started.get(port);
    if (!entry || entry.closed) {
      const created = { promise: null, service: null, closed: false, closePromise: null };
      created.promise = startModelRadarService({
        port,
        magpieDir: options.magpieDir,
        stateFile: options.stateFile,
        gatewayUrl: options.gatewayUrl,
        magpieCli: options.magpieCli,
      }).then((service) => {
        created.service = service;
        return service;
      }).catch((error) => {
        if (started.get(port) === created) started.delete(port);
        throw error;
      });
      entry = created;
      started.set(port, entry);
    }
    const service = await entry.promise;
    return {
      ok: true,
      port: service.port,
      build: SERVICE_BUILD,
      close: () => {
        if (!entry.closePromise) {
          entry.closed = true;
          if (started.get(port) === entry) started.delete(port);
          entry.closePromise = service.close();
        }
        return entry.closePromise;
      },
    };
  },
};
