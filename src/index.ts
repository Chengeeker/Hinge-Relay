import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Acknowledgement, Env, Receipt, RelayManifest, TransferRecord, UploadedPart } from "./types";
import {
  authenticateDevice,
  bearerToken,
  constantTimeEqual,
  MIN_ADMIN_TOKEN_LENGTH,
  verifyAdminToken,
  readDevice,
  sha256Hex,
} from "./lib/auth";
import {
  acknowledgementKey,
  adminSessionKey,
  adminTicketKey,
  adminTicketUsedKey,
  blobKey,
  deviceKey,
  inboxKey,
  insertJson,
  inviteKey,
  inviteUsedKey,
  MAX_PART_SHARDS,
  readJson,
  readManifest,
  readTransfer,
  receiptKey,
  recordPart,
  removeTransfer,
  transferKey,
  uploadedParts,
  writeJson,
} from "./lib/r2";
import {
  API_VERSION,
  CONFIG_SCHEMA_VERSION,
  isFiniteInteger,
  isManifest,
  isSafeId,
  isTransferId,
  isUploadedPart,
  MAX_PART_COUNT,
  PART_SIZE,
  RELAY_VERSION,
  safeName,
  ttlHours,
} from "./lib/validation";
import { parseQueryPeers } from "./lib/hub";
import { claimCleanup, cleanupExpired } from "./lib/cleanup";
import { WEB_UI_CSP, WEB_UI_HTML } from "./lib/webui";

export { cleanupExpired };

const app = new Hono<{ Bindings: Env }>();

function json(c: Context<{ Bindings: Env }>, body: unknown, status: ContentfulStatusCode = 200): Response {
  return c.json(body, status);
}

function error(c: Context<{ Bindings: Env }>, message: string, status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 415 | 422 | 429 | 500 | 503): Response {
  return json(c, { error: message }, status);
}

app.get("/", (c) => c.html(WEB_UI_HTML, 200, {
  "Cache-Control": "no-store",
  "Content-Security-Policy": WEB_UI_CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
}));

app.use("/v1/*", async (c, next) => {
  if (c.req.method === "OPTIONS") c.res = new Response(null, { status: 204 });
  else await next();
  const headers = c.res.headers;
  headers.set("Cache-Control", "no-store");
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Hinge-Relay-Device");
  headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
});

// Bound request parsing independently of the host's HTTP upload limit. The
// largest completion may include 10,000 part numbers and their quoted ETags.
const jsonLimit = (maxSize: number) => bodyLimit({
  maxSize, onError: (c) => c.json({ error: "JSON request too large" }, 413),
});
const smallBody = jsonLimit(16 * 1024);
app.use("/v1/register", smallBody);
app.use("/v1/register/invite", smallBody);
app.use("/v1/invites", smallBody);
app.use("/v1/admin/invites", smallBody);
app.use("/v1/transfers", smallBody);
app.use("/v1/transfers/:transferId/complete", jsonLimit(4 * 1024 * 1024));

app.onError((cause, c) => {
  // Never echo provider diagnostics, storage keys or request credentials.
  if (/\b429\b|too many requests|rate limit/i.test(cause.message)) {
    c.header("Retry-After", "5");
    return error(c, "storage temporarily rate limited", 429);
  }
  return error(c, "relay operation failed", 500);
});

app.get("/v1/health", (c) => {
  const capabilities = c.env.RELAY_CAPABILITIES
    ? c.env.RELAY_CAPABILITIES.split(",").map((s) => s.trim()).filter(Boolean)
    : c.env.HUB
      ? ["files-v1", "presence-v1", "signal-v1", "desktop-v1", "invite-v1", "admin-ui-v1"]
      : ["files-v1", "invite-v1", "admin-ui-v1"];
  return json(c, {
    service: "hinge-relay",
    relayVersion: RELAY_VERSION,
    apiVersion: API_VERSION,
    configSchemaVersion: CONFIG_SCHEMA_VERSION,
    serverTime: Math.floor(Date.now() / 1000),
    maxTtlHours: ttlHours(c.env.DEFAULT_TTL_HOURS),
    capabilities,
  });
});

app.get("/v1/presence", async (c) => {
  const device = await authenticateDevice(c.req.raw, c.env);
  if (!device) return error(c, "device authentication failed", 401);
  if (!c.env.HUB) return error(c, "presence not supported on this deployment", 404);
  const peers = parseQueryPeers(c.req.query("peers"));
  if (peers === null) return error(c, "invalid peers query", 422);
  const hub = c.env.HUB.get(c.env.HUB.idFromName("hub"));
  return hub.fetch(`https://hub.internal/internal/presence?peers=${encodeURIComponent(peers.join(","))}`, {
    headers: { "X-Hinge-Internal-Device": device.relayDeviceId },
  });
});

app.post("/v1/maintenance/cleanup", async (c) => {
  const secret = c.env.RELAY_CLEANUP_TOKEN?.trim() ?? "";
  if (secret.length < 32 || secret === c.env.RELAY_ADMIN_TOKEN?.trim()) return error(c, "not found", 404);
  const token = bearerToken(c.req.raw);
  if (!token || !constantTimeEqual(token, secret)) return error(c, "maintenance authentication failed", 401);
  if (!await claimCleanup(c.env)) {
    c.header("Retry-After", "60");
    return error(c, "cleanup already requested", 429);
  }
  await cleanupExpired(c.env);
  return json(c, { ok: true });
});

async function registerNewDevice(c: Context<{ Bindings: Env }>, body: Record<string, unknown>): Promise<Response> {
  const relayDeviceId = body?.relayDeviceId;
  if (!isSafeId(relayDeviceId)) return error(c, "invalid relayDeviceId", 422);
  const now = Math.floor(Date.now() / 1000);
  const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
  const token = base64Url(tokenBytes);
  const record = {
    version: 1 as const,
    relayDeviceId,
    tokenHash: await sha256Hex(token),
    name: safeName(body.name, "Hinge device"),
    platform: safeName(body.platform, "unknown"),
    clientVersion: safeName(body.clientVersion, "unknown"),
    registeredAt: now,
    lastSeen: now,
  };
  await writeJson(c.env, deviceKey(relayDeviceId), record);
  return json(c, { relayDeviceId, deviceToken: token, apiVersion: API_VERSION });
}

app.post("/v1/register", async (c) => {
  const adminAuth = verifyAdminToken(c.req.raw, c.env);
  if (adminAuth === "not_configured") {
    return json(c, {
      error: `RELAY_ADMIN_TOKEN is not configured or is shorter than ${MIN_ADMIN_TOKEN_LENGTH} characters. Configure the deployment secret and restart or redeploy.`,
      code: "admin_token_not_configured",
    }, 503);
  }
  if (adminAuth === "invalid") {
    return json(c, {
      error: "Admin token is missing or incorrect. Check the Relay URL, confirm the saved secret is active, and paste its exact value.",
      code: "admin_auth_failed",
    }, 401);
  }

  let body: Record<string, unknown>;
  try {
    body = await c.req.json<Record<string, unknown>>();
  } catch {
    return error(c, "invalid JSON body", 400);
  }
  return registerNewDevice(c, body);
});

async function requireAdmin(c: Context<{ Bindings: Env }>): Promise<Response | null> {
  const token = bearerToken(c.req.raw);
  if (token && token.length >= 32 && token.length <= 128) {
    const hash = await sha256Hex(token);
    const session = await readJson<{ version: number; expiresAt: number }>(c.env, adminSessionKey(hash));
    if (session && session.version === 1 && Number.isFinite(session.expiresAt) && session.expiresAt > Math.floor(Date.now() / 1000)) {
      return null;
    }
  }
  const adminAuth = verifyAdminToken(c.req.raw, c.env);
  if (adminAuth === "not_configured") {
    return json(c, {
      error: `RELAY_ADMIN_TOKEN is not configured or is shorter than ${MIN_ADMIN_TOKEN_LENGTH} characters. Configure the deployment secret and restart or redeploy.`,
      code: "admin_token_not_configured",
    }, 503);
  }
  if (adminAuth === "invalid") {
    return json(c, {
      error: "Admin token is missing or incorrect. Check the Relay URL, confirm the saved secret is active, and paste its exact value.",
      code: "admin_auth_failed",
    }, 401);
  }
  return null;
}

app.post("/v1/admin/web-ticket", async (c) => {
  const device = await authenticateDevice(c.req.raw, c.env);
  if (!device) return error(c, "device authentication failed", 401);
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + 120;
  const ticket = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const hash = await sha256Hex(ticket);
  await writeJson(c.env, adminTicketKey(hash), {
    version: 1,
    createdBy: device.relayDeviceId,
    createdAt: now,
    expiresAt,
  });
  return json(c, { ticket, expiresAt });
});

app.post("/v1/admin/exchange", async (c) => {
  const ticket = bearerToken(c.req.raw);
  if (!ticket || ticket.length < 32 || ticket.length > 128) {
    return json(c, { error: "Web login ticket is missing or invalid.", code: "ticket_invalid" }, 401);
  }
  const hash = await sha256Hex(ticket);
  const record = await readJson<{ version: number; expiresAt: number }>(c.env, adminTicketKey(hash));
  if (!record || record.version !== 1 || !Number.isFinite(record.expiresAt)) {
    return json(c, { error: "Web login ticket not found or already used.", code: "ticket_invalid" }, 401);
  }
  const now = Math.floor(Date.now() / 1000);
  if (record.expiresAt <= now) {
    await c.env.BUCKET.delete(adminTicketKey(hash));
    return json(c, { error: "Web login ticket has expired. Re-open from Hinge.", code: "ticket_expired" }, 410);
  }
  const claimed = await insertJson(c.env, adminTicketUsedKey(hash), { usedAt: now, expiresAt: record.expiresAt });
  if (!claimed) {
    return json(c, { error: "Web login ticket has already been used.", code: "ticket_used" }, 409);
  }
  await c.env.BUCKET.delete(adminTicketKey(hash));
  const sessionToken = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const sessionExpiresAt = now + 1800;
  await writeJson(c.env, adminSessionKey(await sha256Hex(sessionToken)), {
    version: 1,
    expiresAt: sessionExpiresAt,
  });
  return json(c, { sessionToken, expiresAt: sessionExpiresAt });
});

async function issueInvite(c: Context<{ Bindings: Env }>, createdBy: string): Promise<Response> {
  let body: Record<string, unknown> = {};
  try {
    const raw = await c.req.text();
    if (raw.trim().length > 0) body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return error(c, "invalid JSON body", 400);
  }
  const requested = typeof body.ttlSeconds === "number" && Number.isFinite(body.ttlSeconds)
    ? Math.floor(body.ttlSeconds)
    : 600;
  const ttlSeconds = Math.min(Math.max(requested, 60), 1800);
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + ttlSeconds;
  const inviteCode = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const hash = await sha256Hex(inviteCode);
  await writeJson(c.env, inviteKey(hash), {
    version: 1,
    createdBy,
    createdAt: now,
    expiresAt,
  });
  return json(c, { inviteCode, expiresAt });
}

app.get("/v1/admin/devices", async (c) => {
  const denied = await requireAdmin(c);
  if (denied) return denied;
  const listed = await c.env.BUCKET.list({ prefix: "devices/", limit: 100 });
  const rawDevices = [];
  for (const obj of listed.objects) {
    const id = obj.key.replace(/^devices\//, "").replace(/\.json$/, "");
    if (!isSafeId(id)) continue;
    const device = await readDevice(c.env, id);
    if (!device) continue;
    rawDevices.push(device);
  }
  let onlineMap: Record<string, { online?: boolean; lastSeen?: number | null }> = {};
  if (c.env.HUB && rawDevices.length > 0) {
    try {
      const peers = rawDevices.slice(0, 32).map((d) => d.relayDeviceId).join(",");
      const hub = c.env.HUB.get(c.env.HUB.idFromName("hub"));
      const res = await hub.fetch(`https://hub.internal/internal/presence?peers=${encodeURIComponent(peers)}`, {
        headers: { "X-Hinge-Internal-Device": rawDevices[0].relayDeviceId },
      });
      if (res.ok) {
        const data = await res.json() as { peers?: Record<string, { online?: boolean; lastSeen?: number | null }> };
        onlineMap = data.peers ?? {};
      }
    } catch {
      // Presence lookup is best-effort for the admin overview.
    }
  }
  const items = rawDevices.map((d) => ({
    relayDeviceId: d.relayDeviceId,
    name: d.name,
    platform: d.platform,
    clientVersion: d.clientVersion,
    registeredAt: d.registeredAt,
    lastSeen: onlineMap[d.relayDeviceId]?.lastSeen ?? d.lastSeen * 1000,
    online: onlineMap[d.relayDeviceId]?.online === true,
  }));
  return json(c, { items });
});

app.delete("/v1/admin/devices/:relayDeviceId", async (c) => {
  const denied = await requireAdmin(c);
  if (denied) return denied;
  const id = c.req.param("relayDeviceId");
  if (!isSafeId(id)) return error(c, "invalid relayDeviceId", 422);
  await c.env.BUCKET.delete(deviceKey(id));
  return new Response(null, { status: 204 });
});

app.post("/v1/admin/invites", async (c) => {
  const denied = await requireAdmin(c);
  if (denied) return denied;
  return issueInvite(c, "admin-ui");
});

app.post("/v1/admin/cleanup", async (c) => {
  const denied = await requireAdmin(c);
  if (denied) return denied;
  if (!await claimCleanup(c.env)) {
    c.header("Retry-After", "60");
    return error(c, "cleanup already requested", 429);
  }
  await cleanupExpired(c.env);
  return json(c, { ok: true });
});

app.post("/v1/invites", async (c) => {
  const issuer = await authenticateDevice(c.req.raw, c.env);
  if (!issuer) return error(c, "device authentication failed", 401);
  return issueInvite(c, issuer.relayDeviceId);
});

app.post("/v1/register/invite", async (c) => {
  const inviteCode = bearerToken(c.req.raw);
  if (!inviteCode || inviteCode.length < 32 || inviteCode.length > 128) {
    return json(c, { error: "Invite code is missing or invalid.", code: "invite_invalid" }, 401);
  }
  let body: Record<string, unknown>;
  try {
    body = await c.req.json<Record<string, unknown>>();
  } catch {
    return error(c, "invalid JSON body", 400);
  }
  if (!isSafeId(body?.relayDeviceId)) return error(c, "invalid relayDeviceId", 422);

  const hash = await sha256Hex(inviteCode);
  const invite = await readJson<{ version: number; expiresAt: number }>(c.env, inviteKey(hash));
  if (!invite || invite.version !== 1 || !Number.isFinite(invite.expiresAt)) {
    return json(c, { error: "Invite code not found or already used.", code: "invite_invalid" }, 401);
  }
  const now = Math.floor(Date.now() / 1000);
  if (invite.expiresAt <= now) {
    await c.env.BUCKET.delete(inviteKey(hash));
    return json(c, { error: "Invite code has expired. Generate a new authorization code on an already-registered device.", code: "invite_expired" }, 410);
  }
  // Atomic single-use claim across edge instances (R2 onlyIf / SQLite ON CONFLICT DO NOTHING).
  const claimed = await insertJson(c.env, inviteUsedKey(hash), { usedAt: now, expiresAt: invite.expiresAt });
  if (!claimed) {
    return json(c, { error: "Invite code has already been used.", code: "invite_used" }, 409);
  }
  await c.env.BUCKET.delete(inviteKey(hash));
  return registerNewDevice(c, body);
});

app.get("/v1/devices/:relayDeviceId", async (c) => {
  const sender = await authenticateDevice(c.req.raw, c.env);
  if (!sender) return error(c, "device authentication failed", 401);
  const relayDeviceId = c.req.param("relayDeviceId");
  if (!isSafeId(relayDeviceId)) return error(c, "invalid relayDeviceId", 422);
  const target = await readDevice(c.env, relayDeviceId);
  return json(c, { registered: target !== null });
});

async function sessionResponse(
  c: Context<{ Bindings: Env }>, record: TransferRecord, receiver: string, count: number, expiresAt: number,
): Promise<Response> {
  if (record.receiverRelayDeviceId !== receiver || record.partCount !== count || record.expiresAt !== expiresAt) {
    return error(c, "transfer id collision", 409);
  }
  if (record.expiresAt <= Math.floor(Date.now() / 1000)) return error(c, "transfer expired", 410);
  if (await c.env.BUCKET.head(inboxKey(receiver, record.transferId)) ||
      await c.env.BUCKET.head(acknowledgementKey(receiver, record.transferId))) {
    return error(c, "transfer already completed", 409);
  }
  return json(c, {
    transferId: record.transferId, uploadId: record.uploadId,
    partSize: record.partSize, partCount: record.partCount,
    expiresAt: record.expiresAt, createdAt: record.createdAt,
    uploadedParts: await uploadedParts(c.env, record),
  });
}

app.post("/v1/transfers", async (c) => {
  const sender = await authenticateDevice(c.req.raw, c.env);
  if (!sender) return error(c, "device authentication failed", 401);

  let body: Record<string, unknown>;
  try {
    body = await c.req.json<Record<string, unknown>>();
  } catch {
    return error(c, "invalid JSON body", 400);
  }
  if (!body) return error(c, "invalid transfer metadata", 422);
  const transferId = body.transferId;
  const receiver = body.receiverRelayDeviceId;
  const partCount = body.partCount;
  const expiresAt = body.expiresAt;
  if (!isTransferId(transferId) || !isSafeId(receiver) ||
      body.partSize !== PART_SIZE || !isFiniteInteger(partCount, 1, MAX_PART_COUNT) ||
      !isFiniteInteger(expiresAt, 1, Number.MAX_SAFE_INTEGER)) {
    return error(c, "invalid transfer metadata", 422);
  }
  if (!(await readDevice(c.env, receiver))) return error(c, "receiver is not registered", 404);

  const existing = await readTransfer(c.env, sender.relayDeviceId, transferId);
  if (existing) return sessionResponse(c, existing, receiver, partCount, expiresAt);
  const now = Math.floor(Date.now() / 1000);
  if (expiresAt <= now) return error(c, "transfer expired", 410);
  if (expiresAt > now + ttlHours(c.env.DEFAULT_TTL_HOURS) * 3600) return error(c, "expiry exceeds server TTL", 422);
  if (await readManifest(c.env, receiver, transferId) ||
      await readJson(c.env, acknowledgementKey(receiver, transferId)) ||
      await c.env.BUCKET.head(blobKey(receiver, transferId))) {
    return error(c, "transfer already completed or id in use", 409);
  }

  const objectKey = blobKey(receiver, transferId);
  const upload = await c.env.BUCKET.createMultipartUpload(objectKey, {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: { relaySender: sender.relayDeviceId, relayTransfer: transferId },
  });
  const record: TransferRecord = {
    version: 1,
    transferId,
    senderRelayDeviceId: sender.relayDeviceId,
    receiverRelayDeviceId: receiver,
    objectKey,
    uploadId: upload.uploadId,
    partSize: PART_SIZE,
    partCount,
    expiresAt,
    createdAt: now,
    parts: {},
    partShards: Math.min(partCount, MAX_PART_SHARDS),
  };
  if (!await insertJson(c.env, transferKey(sender.relayDeviceId, transferId), record)) {
    await upload.abort();
    const winner = await readTransfer(c.env, sender.relayDeviceId, transferId);
    if (!winner) return error(c, "transfer already completed", 409);
    return sessionResponse(c, winner, receiver, partCount, expiresAt);
  }
  return json(c, { transferId, uploadId: upload.uploadId, partSize: PART_SIZE, partCount,
    createdAt: now, expiresAt, uploadedParts: [] });
});

app.put("/v1/transfers/:transferId/parts/:partNumber", async (c) => {
  const sender = await authenticateDevice(c.req.raw, c.env);
  if (!sender) return error(c, "device authentication failed", 401);
  const transferId = c.req.param("transferId");
  const partNumber = Number(c.req.param("partNumber"));
  if (!isTransferId(transferId) || !isFiniteInteger(partNumber, 1, MAX_PART_COUNT)) return error(c, "invalid part", 422);
  const record = await readTransfer(c.env, sender.relayDeviceId, transferId);
  if (!record) return error(c, "transfer not found", 404);
  if (partNumber > record.partCount) return error(c, "part is outside transfer", 422);
  if (Math.floor(Date.now() / 1000) >= record.expiresAt) return error(c, "transfer expired", 410);
  const uploadId = c.req.query("uploadId");
  if (!uploadId || uploadId !== record.uploadId) return error(c, "invalid upload id", 422);
  const length = Number(c.req.header("Content-Length") ?? "0");
  if (!Number.isSafeInteger(length) || length > record.partSize + 16 || length < 16 ||
      (partNumber < record.partCount && length !== record.partSize + 16)) {
    return error(c, "invalid encrypted part size", 413);
  }
  if (!c.req.raw.body) return error(c, "missing request body", 400);

  const upload = c.env.BUCKET.resumeMultipartUpload(record.objectKey, record.uploadId);
  const uploaded = await upload.uploadPart(partNumber, c.req.raw.body);
  if (!isUploadedPart(uploaded) || uploaded.partNumber !== partNumber) return error(c, "invalid stored part", 500);
  await recordPart(c.env, record, uploaded);
  return json(c, { partNumber: uploaded.partNumber, etag: uploaded.etag });
});

app.post("/v1/transfers/:transferId/complete", async (c) => {
  const sender = await authenticateDevice(c.req.raw, c.env);
  if (!sender) return error(c, "device authentication failed", 401);
  const transferId = c.req.param("transferId");
  if (!isTransferId(transferId)) return error(c, "invalid transfer id", 422);
  const record = await readTransfer(c.env, sender.relayDeviceId, transferId);

  let body: Record<string, unknown>;
  try {
    body = await c.req.json<Record<string, unknown>>();
  } catch {
    return error(c, "invalid JSON body", 400);
  }
  const manifest = body?.manifest;
  const rawParts = body?.parts;
  // Never persist unbounded extra properties from a completion request in a
  // manifest. The v1 wire format consists of exactly 13 validated fields.
  if (!isManifest(manifest) || Object.keys(manifest).length !== 13 || manifest.transferId !== transferId ||
      manifest.senderRelayDeviceId !== sender.relayDeviceId) {
    return error(c, "invalid completion manifest", 422);
  }
  const acknowledged = await readJson<Acknowledgement>(c.env,
    acknowledgementKey(manifest.receiverRelayDeviceId, transferId));
  if (acknowledged) {
    if (!sameManifest(acknowledged.manifest, manifest)) return error(c, "completion manifest changed", 409);
    if (acknowledged.receipt.deliveredAt + ttlHours(c.env.DEFAULT_TTL_HOURS) * 3600 <= Date.now() / 1000) {
      return error(c, "acknowledgement expired", 410);
    }
    return json(c, { transferId, status: "delivered" });
  }
  if (manifest.expiresAt <= Math.floor(Date.now() / 1000)) return error(c, "transfer expired", 410);
  const published = await readManifest(c.env, manifest.receiverRelayDeviceId, transferId);
  if (published) {
    if (!sameManifest(published, manifest)) return error(c, "completion manifest changed", 409);
    return json(c, { transferId, status: "stored" });
  }
  if (!record) return error(c, "transfer not found", 404);
  if (manifest.receiverRelayDeviceId !== record.receiverRelayDeviceId ||
      (body.uploadId !== undefined && body.uploadId !== record.uploadId) ||
      manifest.partSize !== record.partSize || manifest.partCount !== record.partCount ||
      !Array.isArray(rawParts) || rawParts.length !== record.partCount ||
      manifest.expiresAt !== record.expiresAt) {
    return error(c, "invalid completion manifest", 422);
  }
  const parts = rawParts.filter(isUploadedPart) as UploadedPart[];
  if (parts.length !== rawParts.length) {
    return error(c, "invalid completed parts", 422);
  }
  parts.sort((a, b) => a.partNumber - b.partNumber);
  const saved = await uploadedParts(c.env, record);
  if (saved.length !== parts.length || parts.some((part, index) => part.partNumber !== index + 1 ||
      saved[index].partNumber !== part.partNumber || saved[index].etag !== part.etag)) {
    return error(c, "part etag mismatch", 422);
  }

  let object = await c.env.BUCKET.head(record.objectKey);
  if (object && (object.customMetadata?.relaySender !== sender.relayDeviceId ||
      object.customMetadata?.relayTransfer !== transferId)) {
    return error(c, "completed object identity mismatch", 409);
  }
  if (!object) {
    const upload = c.env.BUCKET.resumeMultipartUpload(record.objectKey, record.uploadId);
    object = await upload.complete(parts);
  }
  if (!object) return error(c, "completed object is missing", 500);
  if (object.size !== manifest.ciphertextSize) return error(c, "completed object size mismatch", 422);
  if (manifest.expiresAt <= Math.floor(Date.now() / 1000)) return error(c, "transfer expired", 410);
  if (!await insertJson(c.env, inboxKey(record.receiverRelayDeviceId, transferId), manifest)) {
    const winner = await readManifest(c.env, record.receiverRelayDeviceId, transferId);
    if (!winner || !sameManifest(winner, manifest)) return error(c, "completion manifest changed", 409);
  }
  // The inbox is authoritative once published. A failed state cleanup is
  // retried by maintenance and must not turn a completed upload into a failure.
  await removeTransfer(c.env, record).catch(() => console.warn("transfer cleanup deferred"));
  return json(c, { transferId, status: "stored" });
});

app.get("/v1/inbox", async (c) => {
  const receiver = await authenticateDevice(c.req.raw, c.env);
  if (!receiver) return error(c, "device authentication failed", 401);
  const listed = await c.env.BUCKET.list({ prefix: `inbox/${receiver.relayDeviceId}/`, limit: 20, cursor: c.req.query("cursor") });
  const items: RelayManifest[] = [];
  for (const object of listed.objects) {
    const manifest = await readJson<RelayManifest>(c.env, object.key);
    if (manifest && isManifest(manifest) && manifest.receiverRelayDeviceId === receiver.relayDeviceId &&
        manifest.expiresAt > Math.floor(Date.now() / 1000)) items.push(manifest);
  }
  return json(c, { items, cursor: listed.truncated ? listed.cursor : null });
});

app.get("/v1/transfers/:transferId/parts/:partNumber", async (c) => {
  const receiver = await authenticateDevice(c.req.raw, c.env);
  if (!receiver) return error(c, "device authentication failed", 401);
  const transferId = c.req.param("transferId");
  const partNumber = Number(c.req.param("partNumber"));
  if (!isTransferId(transferId) || !isFiniteInteger(partNumber, 1, MAX_PART_COUNT)) return error(c, "invalid part", 422);
  const manifest = await readManifest(c.env, receiver.relayDeviceId, transferId);
  if (!manifest) return error(c, "transfer not found", 404);
  if (!isManifest(manifest) || manifest.transferId !== transferId ||
      manifest.receiverRelayDeviceId !== receiver.relayDeviceId || manifest.expiresAt <= Math.floor(Date.now() / 1000)) {
    return error(c, "transfer expired", 410);
  }
  if (partNumber > manifest.partCount) return error(c, "part is outside transfer", 422);
  const fullPartSize = manifest.partSize + 16;
  const offset = (partNumber - 1) * fullPartSize;
  const length = partNumber === manifest.partCount
    ? manifest.ciphertextSize - offset
    : fullPartSize;
  if (length < 16 || offset < 0 || offset + length > manifest.ciphertextSize) return error(c, "invalid manifest range", 422);
  const object = await c.env.BUCKET.get(blobKey(receiver.relayDeviceId, transferId), { range: { offset, length } });
  if (!object) return error(c, "transfer blob not found", 404);
  return new Response(object.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(length),
      "Cache-Control": "no-store",
    },
  });
});

app.post("/v1/transfers/:transferId/ack", async (c) => {
  const receiver = await authenticateDevice(c.req.raw, c.env);
  if (!receiver) return error(c, "device authentication failed", 401);
  const transferId = c.req.param("transferId");
  if (!isTransferId(transferId)) return error(c, "invalid transfer id", 422);
  const previous = await readJson<Acknowledgement>(c.env, acknowledgementKey(receiver.relayDeviceId, transferId));
  if (previous && previous.receipt.deliveredAt + ttlHours(c.env.DEFAULT_TTL_HOURS) * 3600 <= Date.now() / 1000) {
    return error(c, "acknowledgement expired", 410);
  }
  const manifest = previous?.manifest ?? await readManifest(c.env, receiver.relayDeviceId, transferId);
  if (!manifest) return error(c, "transfer not found", 404);
  if (!isManifest(manifest) || manifest.transferId !== transferId || manifest.receiverRelayDeviceId !== receiver.relayDeviceId) {
    return error(c, "invalid stored manifest", 422);
  }
  if (!previous && manifest.expiresAt <= Math.floor(Date.now() / 1000)) return error(c, "transfer expired", 410);
  const receipt: Receipt = previous?.receipt ?? {
    version: 1,
    transferId,
    senderRelayDeviceId: manifest.senderRelayDeviceId,
    receiverRelayDeviceId: receiver.relayDeviceId,
    status: "delivered",
    deliveredAt: Math.floor(Date.now() / 1000),
  };
  if (!previous) {
    await insertJson(c.env, acknowledgementKey(receiver.relayDeviceId, transferId), { manifest, receipt });
  } else if (!await c.env.BUCKET.head(inboxKey(receiver.relayDeviceId, transferId))) {
    // The manifest is deleted last. Its absence proves the receipt was
    // persisted, even if the sender has already consumed and deleted it.
    return json(c, { transferId, status: "delivered" });
  }
  await insertJson(c.env, receiptKey(manifest.senderRelayDeviceId, transferId), receipt);
  await c.env.BUCKET.delete(blobKey(receiver.relayDeviceId, transferId));
  await c.env.BUCKET.delete(inboxKey(receiver.relayDeviceId, transferId));
  return json(c, { transferId, status: "delivered" });
});

app.get("/v1/receipts", async (c) => {
  const sender = await authenticateDevice(c.req.raw, c.env);
  if (!sender) return error(c, "device authentication failed", 401);
  const listed = await c.env.BUCKET.list({ prefix: `receipts/${sender.relayDeviceId}/`, limit: 20, cursor: c.req.query("cursor") });
  const items: Receipt[] = [];
  for (const object of listed.objects) {
    const receipt = await readJson<Receipt>(c.env, object.key);
    if (receipt && receipt.senderRelayDeviceId === sender.relayDeviceId &&
        receipt.deliveredAt + ttlHours(c.env.DEFAULT_TTL_HOURS) * 3600 > Date.now() / 1000) items.push(receipt);
  }
  return json(c, { items, cursor: listed.truncated ? listed.cursor : null });
});

app.delete("/v1/receipts/:transferId", async (c) => {
  const sender = await authenticateDevice(c.req.raw, c.env);
  if (!sender) return error(c, "device authentication failed", 401);
  const transferId = c.req.param("transferId");
  if (!isTransferId(transferId)) return error(c, "invalid transfer id", 422);
  await c.env.BUCKET.delete(receiptKey(sender.relayDeviceId, transferId));
  return new Response(null, { status: 204 });
});

app.notFound((c) => error(c, "not found", 404));

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function sameManifest(left: RelayManifest, right: RelayManifest): boolean {
  return isManifest(left) && Object.keys(left).length === Object.keys(right).length && Object.keys(right).every(key =>
    left[key as keyof RelayManifest] === right[key as keyof RelayManifest]);
}

// Shared Fetch API for Worker, Pages and standalone hosts.
export async function fetchRelay(request: Request, env: Env): Promise<Response> {
  return app.fetch(request, env);
}

export default {
  fetch: (request: Request, env: Env, _ctx?: unknown) => fetchRelay(request, env),
  scheduled: (_event: unknown, env: Env) => cleanupExpired(env),
};
