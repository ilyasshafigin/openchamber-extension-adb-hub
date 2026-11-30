import { createServiceHost } from "@openchamber/sdk";
import { realExecutor } from "./executor";
import { createAdbHubServer } from "./server";

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) process.exit(1);
const host = createServiceHost({ env: process.env });
const service = createAdbHubServer({ token, executor: realExecutor, emit: (topic, batch) => {
  if (!batch) return host.emit(topic);
  return host.emit(topic, { state: { ...batch.state }, entries: batch.entries.map(entry => ({ ...entry })) });
} });
let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true; await service.close(); process.exit(0);
};
process.once("SIGTERM", () => { void shutdown(); });
process.once("SIGINT", () => { void shutdown(); });
service.listen(port).catch(async () => { await service.close(); process.exit(1); });
