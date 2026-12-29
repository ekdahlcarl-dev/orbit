import { logger } from "../lib/logger";
import { runWorkerIteration } from "./iteration";
export { runWorkerIteration } from "./iteration";

if (import.meta.url === `file://${process.argv[1]}`) {
  const interval = Number(process.env.WORKER_POLL_MS ?? 2000); logger.info({ interval }, "ORBIT worker started"); let running = false;
  setInterval(async () => { if (running) return; running = true; try { await runWorkerIteration(); } catch { } finally { running = false; } }, interval);
}
