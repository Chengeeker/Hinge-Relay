import { serve } from "@hono/node-server";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { cleanupExpired, fetchRelay } from "../index";
import type { Env } from "../types";
import { SqliteBucket } from "./sqlite";

const hostname = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
const admin = process.env.RELAY_ADMIN_TOKEN?.trim();
if (!admin || admin.length < 16) throw new Error("Set RELAY_ADMIN_TOKEN to a strong random token of at least 16 characters");

const directory = resolve(process.env.RELAY_DATA_DIR || "./relay-data");
process.umask(0o077);
mkdirSync(directory, { recursive: true, mode: 0o700 });
const bucket = new SqliteBucket(resolve(directory, "relay.sqlite"));
const env: Env = {
  BUCKET: bucket,
  RELAY_ADMIN_TOKEN: admin,
  DEFAULT_TTL_HOURS: process.env.DEFAULT_TTL_HOURS,
};

let cleaning: Promise<void> | undefined;
function maintain() {
  cleaning ??= cleanupExpired(env)
    .then(() => bucket.sweepUnpublished())
    .catch(() => console.error("Relay maintenance failed. Check database access and free disk space."))
    .finally(() => { cleaning = undefined; });
}
const timer = setInterval(maintain, 60 * 60 * 1000);
maintain();

const server = serve({
  hostname, port,
  fetch: (request) => fetchRelay(request, env),
}, () => console.log("Hinge Relay listening on " + hostname + ":" + port));

function shutdown() {
  clearInterval(timer);
  server.close(async () => {
    await cleaning;
    bucket.close();
  });
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
