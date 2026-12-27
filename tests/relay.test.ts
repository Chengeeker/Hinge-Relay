import { describe, expect, expectTypeOf, it } from "vitest";
import worker, { cleanupExpired, fetchRelay } from "../src/index";
import { isManifest, MAX_PART_COUNT, PART_SIZE } from "../src/lib/validation";
import type { Env, RelayBucket } from "../src/types";

const adminToken = "A".repeat(8);
const senderId = "sender-device-01";
const receiverId = "receiver-device-01";
const transferId = "123e4567-e89b-42d3-a456-426614174000";

type StoredObject = {
  bytes: Uint8Array;
  contentType?: string;
  customMetadata?: Record<string, string>;
};

class MemoryBucket implements RelayBucket {
  private readonly objects = new Map<string, StoredObject>();
  private readonly uploads = new Map<string, { key: string; parts: Map<number, Uint8Array>; customMetadata?: Record<string, string> }>();
  private nextUpload = 1;
  failInboxWrite = false;
  failInboxDelete = false;
  failDelete?: string;

  async get(key: string, options?: { range?: { offset: number; length: number } }): Promise<any> {
    const stored = this.objects.get(key);
    if (!stored) return null;
    const bytes = options?.range
      ? stored.bytes.slice(options.range.offset, options.range.offset + options.range.length)
      : stored.bytes;
    return objectBody(key, bytes, stored.contentType);
  }

  async head(key: string): Promise<any> {
    const stored = this.objects.get(key);
    return stored ? { key, size: stored.bytes.length, customMetadata: stored.customMetadata } : null;
  }

  async put(key: string, value: unknown, options?: Parameters<RelayBucket["put"]>[2]): Promise<void | null> {
    if (key.startsWith("inbox/") && this.failInboxWrite) {
      this.failInboxWrite = false;
      throw new Error("simulated inbox write failure");
    }
    const bytes = await bodyBytes(value);
    if (options?.onlyIf?.etagDoesNotMatch === "*" && this.objects.has(key)) return null;
    this.objects.set(key, {
      bytes,
      contentType: options?.httpMetadata?.contentType,
    });
  }

  async delete(key: string): Promise<void> {
    if (key === this.failDelete) {
      this.failDelete = undefined;
      throw new Error("simulated delete failure");
    }
    if (key.startsWith("inbox/") && this.failInboxDelete) {
      this.failInboxDelete = false;
      throw new Error("simulated inbox delete failure");
    }
    this.objects.delete(key);
  }

  async list(options: { prefix?: string; limit?: number; cursor?: string }): Promise<any> {
    const remaining = [...this.objects.keys()]
      .filter((key) => key.startsWith(options.prefix ?? "") && (!options.cursor || key > options.cursor)).sort();
    const keys = remaining.slice(0, options.limit ?? 1000);
    const truncated = remaining.length > keys.length;
    return { objects: keys.map((key) => ({ key, uploaded: new Date() })), truncated,
      cursor: truncated ? keys.at(-1) : undefined };
  }

  createMultipartUpload(key: string, options?: { customMetadata?: Record<string, string> }): any {
    const uploadId = `upload-${this.nextUpload++}`;
    const upload = { key, parts: new Map<number, Uint8Array>(), customMetadata: options?.customMetadata };
    this.uploads.set(uploadId, upload);
    return this.multipart(uploadId, upload);
  }

  resumeMultipartUpload(key: string, uploadId: string): any {
    const upload = this.uploads.get(uploadId);
    if (!upload || upload.key !== key) throw new Error("upload not found");
    return this.multipart(uploadId, upload);
  }

  private multipart(uploadId: string, upload: { key: string; parts: Map<number, Uint8Array>; customMetadata?: Record<string, string> }): any {
    return {
      uploadId,
      uploadPart: async (partNumber: number, body: ReadableStream<Uint8Array>) => {
        const bytes = new Uint8Array(await new Response(body).arrayBuffer());
        upload.parts.set(partNumber, bytes);
        return { partNumber, etag: `etag-${partNumber}` };
      },
      complete: async (parts: Array<{ partNumber: number }>) => {
        const bytes = parts.flatMap((part) => [...(upload.parts.get(part.partNumber) ?? [])]);
        this.objects.set(upload.key, { bytes: Uint8Array.from(bytes), customMetadata: upload.customMetadata });
        this.uploads.delete(uploadId);
        return this.head(upload.key);
      },
      abort: async () => this.uploads.delete(uploadId),
    };
  }
}

function objectBody(key: string, bytes: Uint8Array, contentType = "application/octet-stream"): any {
  return {
    key,
    size: bytes.length,
    body: new Response(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer).body,
    async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
    async json<T>() { return JSON.parse(new TextDecoder().decode(bytes)) as T; },
    httpMetadata: { contentType },
  };
}

async function bodyBytes(value: unknown): Promise<Uint8Array> {
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ReadableStream) return new Uint8Array(await new Response(value).arrayBuffer());
  return new Uint8Array(await new Response(value as BodyInit).arrayBuffer());
}

function env(bucket: MemoryBucket, configuredAdminToken: string | null = adminToken): Env {
  return {
    BUCKET: bucket,
    RELAY_ADMIN_TOKEN: configuredAdminToken ?? undefined,
    RELAY_VERSION: "test",
    DEFAULT_TTL_HOURS: "24",
  };
}

function auth(token: string, deviceId: string): HeadersInit {
  return {
    Authorization: `Bearer ${token}`,
    "X-Hinge-Relay-Device": deviceId,
  };
}

function metadata(value: string): string {
  return btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function call(
  bucket: MemoryBucket,
  path: string,
  init: RequestInit = {},
  configuredAdminToken: string | null = adminToken,
): Promise<Response> {
  return worker.fetch(
    new Request(`https://relay.test${path}`, init),
    env(bucket, configuredAdminToken),
    {} as ExecutionContext,
  );
}

describe("Hinge Relay API", () => {
  it("accepts the native R2 binding and advertises clock and TTL without exposing deployment details", async () => {
    expectTypeOf<R2Bucket>().toMatchTypeOf<RelayBucket>();
    const bucket = new MemoryBucket();
    const response = await fetchRelay(new Request("https://relay.test/v1/health"), env(bucket));
    const health = await response.json() as { serverTime: number };
    expect(health).toEqual({
      service: "hinge-relay", relayVersion: "3.3.0", apiVersion: 1, configSchemaVersion: 1,
      serverTime: expect.any(Number), maxTtlHours: 24, capabilities: ["files-v1", "invite-v1", "admin-ui-v1"],
    });
    expect(Math.abs(health.serverTime - Math.floor(Date.now() / 1000))).toBeLessThan(5);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("bounds JSON input, including streamed requests with no content length", async () => {
    const bucket = new MemoryBucket();
    for (const path of ["/v1/register", "/v1/transfers", `/v1/transfers/${transferId}/complete`]) {
      const result = await call(bucket, path, {
        method: "POST", body: "x".repeat(path.endsWith("/complete") ? 4 * 1024 * 1024 + 1 : 16385),
      });
      expect(result.status).toBe(413);
    }
  });

  it("requires a separate maintenance secret and throttles repeated requests", async () => {
    const bucket = new MemoryBucket();
    const secret = "m".repeat(32);
    const run = (configured?: string, provided = secret, admin = adminToken) =>
      fetchRelay(new Request("https://relay.test/v1/maintenance/cleanup", {
        method: "POST", headers: { Authorization: `Bearer ${provided}` },
      }), { ...env(bucket, admin), RELAY_CLEANUP_TOKEN: configured });
    await bucket.put("receipts/device/old.json", JSON.stringify({ deliveredAt: 1 }));
    expect((await run()).status).toBe(404);
    expect((await run("short")).status).toBe(404);
    expect((await run(secret, secret, secret)).status).toBe(404);
    expect((await run(secret, adminToken)).status).toBe(401);
    expect(await bucket.head("receipts/device/old.json")).not.toBeNull();
    const results = await Promise.all([run(secret), run(secret)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 429]);
    expect(results.find(r => r.status === 429)?.headers.get("retry-after")).toBe("60");
    expect(await bucket.head("receipts/device/old.json")).toBeNull();
  });

  it("serves the lightweight root web UI and protects admin endpoints", async () => {
    const bucket = new MemoryBucket();
    const page = await call(bucket, "/");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await page.text();
    expect(html).toContain("Hinge Relay");
    expect(html).not.toContain(adminToken);

    expect((await call(bucket, "/v1/admin/devices")).status).toBe(401);
    const reg = await call(bucket, "/v1/register", {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ relayDeviceId: senderId, name: "DeskPC", platform: "windows", clientVersion: "3.14.1" }),
    });
    expect(reg.status).toBe(200);

    const listRes = await call(bucket, "/v1/admin/devices", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(listRes.status).toBe(200);
    const listData = await listRes.json() as { items: Array<{ relayDeviceId: string; name: string; tokenHash?: string }> };
    expect(listData.items).toHaveLength(1);
    expect(listData.items[0].name).toBe("DeskPC");
    expect(listData.items[0].tokenHash).toBeUndefined();

    const adminInvite = await call(bucket, "/v1/admin/invites", {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ttlSeconds: 600 }),
    });
    expect(adminInvite.status).toBe(200);
    expect((await adminInvite.json() as { inviteCode: string }).inviteCode.length).toBeGreaterThanOrEqual(32);

    const revoke = await call(bucket, `/v1/admin/devices/${senderId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(revoke.status).toBe(204);
    const afterRevoke = await call(bucket, "/v1/admin/devices", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect((await afterRevoke.json() as { items: unknown[] }).items).toHaveLength(0);
  });

  it("issues a single-use web-ticket for 1-click admin panel login without RELAY_ADMIN_TOKEN", async () => {
    const bucket = new MemoryBucket();
    const reg = await call(bucket, "/v1/register", {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ relayDeviceId: senderId, name: "DeskPC", platform: "windows" }),
    });
    const { deviceToken } = await reg.json() as { deviceToken: string };

    expect((await call(bucket, "/v1/admin/web-ticket", { method: "POST" })).status).toBe(401);
    const ticketRes = await call(bucket, "/v1/admin/web-ticket", {
      method: "POST",
      headers: auth(deviceToken, senderId),
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = await ticketRes.json() as { ticket: string };

    const exchangeRes = await call(bucket, "/v1/admin/exchange", {
      method: "POST",
      headers: { Authorization: `Bearer ${ticket}` },
    });
    expect(exchangeRes.status).toBe(200);
    const { sessionToken } = await exchangeRes.json() as { sessionToken: string };

    // Ticket replay rejected.
    expect((await call(bucket, "/v1/admin/exchange", {
      method: "POST",
      headers: { Authorization: `Bearer ${ticket}` },
    })).status).toBe(401);

    // Session token grants access to admin API without RELAY_ADMIN_TOKEN.
    const devicesRes = await call(bucket, "/v1/admin/devices", {
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
    expect(devicesRes.status).toBe(200);
    expect((await devicesRes.json() as { items: unknown[] }).items).toHaveLength(1);
  });

  it("does not expose the removed clipboard relay API", async () => {
    const bucket = new MemoryBucket();
    expect((await call(bucket, "/v1/clipboard")).status).toBe(404);
    expect((await call(bucket, "/v1/clipboard", { method: "POST" })).status).toBe(404);
    expect((await call(bucket, `/v1/clipboard/${transferId}/ack`, { method: "POST" })).status).toBe(404);
  });

  it("allows any registered device to issue a single-use short-lived invite for another device", async () => {
    const bucket = new MemoryBucket();
    const first = await call(bucket, "/v1/register", {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ relayDeviceId: senderId, name: "PC", platform: "windows" }),
    });
    const { deviceToken } = await first.json() as { deviceToken: string };

    // Unauthenticated invite creation rejected.
    expect((await call(bucket, "/v1/invites", { method: "POST" })).status).toBe(401);

    // Issue invite using device token (no admin token needed).
    const inviteRes = await call(bucket, "/v1/invites", {
      method: "POST",
      headers: auth(deviceToken, senderId),
      body: JSON.stringify({ ttlSeconds: 600 }),
    });
    expect(inviteRes.status).toBe(200);
    const { inviteCode, expiresAt } = await inviteRes.json() as { inviteCode: string; expiresAt: number };
    expect(inviteCode.length).toBeGreaterThanOrEqual(32);
    expect(expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));

    // Redeem invite once.
    const redeemRes = await call(bucket, "/v1/register/invite", {
      method: "POST",
      headers: { Authorization: `Bearer ${inviteCode}`, "Content-Type": "application/json" },
      body: JSON.stringify({ relayDeviceId: receiverId, name: "Phone", platform: "android" }),
    });
    expect(redeemRes.status).toBe(200);
    const redeemed = await redeemRes.json() as { relayDeviceId: string; deviceToken: string; apiVersion: number };
    expect(redeemed.relayDeviceId).toBe(receiverId);
    expect(redeemed.apiVersion).toBe(1);
    expect(redeemed.deviceToken.length).toBeGreaterThan(16);

    // Replay must fail.
    const replayRes = await call(bucket, "/v1/register/invite", {
      method: "POST",
      headers: { Authorization: `Bearer ${inviteCode}`, "Content-Type": "application/json" },
      body: JSON.stringify({ relayDeviceId: receiverId }),
    });
    expect([401, 409]).toContain(replayRes.status);

    // New device can authenticate normally and even authorize a third device.
    const checkPeer = await call(bucket, `/v1/devices/${senderId}`, {
      headers: auth(redeemed.deviceToken, receiverId),
    });
    expect(checkPeer.status).toBe(200);
    expect((await checkPeer.json() as { registered: boolean }).registered).toBe(true);
  });
  it("accepts an 8-character admin token and distinguishes registration auth failures", async () => {
    const bucket = new MemoryBucket();
    const request = (token: string) => ({
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ relayDeviceId: senderId }),
    });

    const accepted = await call(bucket, "/v1/register", request(adminToken));
    expect(accepted.status).toBe(200);

    const missing = await call(bucket, "/v1/register", request(adminToken), null);
    expect(missing.status).toBe(503);
    expect(await missing.json()).toMatchObject({ code: "admin_token_not_configured" });

    const notConfigured = await call(bucket, "/v1/register", request(adminToken), "short");
    expect(notConfigured.status).toBe(503);
    expect(await notConfigured.json()).toMatchObject({ code: "admin_token_not_configured" });

    const mismatch = await call(bucket, "/v1/register", request("B".repeat(8)));
    expect(mismatch.status).toBe(401);
    expect(await mismatch.json()).toMatchObject({ code: "admin_auth_failed" });
  });

  it("registers devices, stores encrypted multipart data, and emits a receipt", async () => {
    const bucket = new MemoryBucket();
    const senderResponse = await call(bucket, "/v1/register", {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ relayDeviceId: senderId, name: "Sender", platform: "windows", clientVersion: "test" }),
    });
    const receiverResponse = await call(bucket, "/v1/register", {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ relayDeviceId: receiverId, name: "Receiver", platform: "android", clientVersion: "test" }),
    });
    expect(senderResponse.status).toBe(200);
    expect(receiverResponse.status).toBe(200);
    const sender = await senderResponse.json() as { deviceToken: string };
    const receiver = await receiverResponse.json() as { deviceToken: string };

    const health = await call(bucket, "/v1/health");
    expect(health.status).toBe(200);
    expect((await health.json() as { apiVersion: number }).apiVersion).toBe(1);

    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    const createRequest = (count = 1, expires = expiresAt) => call(bucket, "/v1/transfers", {
      method: "POST",
      headers: { ...auth(sender.deviceToken, senderId), "Content-Type": "application/json" },
      body: JSON.stringify({
        transferId,
        receiverRelayDeviceId: receiverId,
        partSize: 8 * 1024 * 1024,
        partCount: count,
        expiresAt: expires,
      }),
    });
    expect((await createRequest(1, 1)).status).toBe(410);
    expect((await createRequest(1, expiresAt + 86400)).status).toBe(422);
    const create = await createRequest();
    expect(create.status).toBe(200);
    const session = await create.json() as { uploadId: string };
    expect(session).toMatchObject({ createdAt: expect.any(Number), expiresAt, uploadedParts: [] });
    expect((await createRequest(2)).status).toBe(409);
    expect((await createRequest(1, expiresAt + 1)).status).toBe(409);

    const encryptedPart = new Uint8Array(16).fill(7);
    const upload = await call(bucket, `/v1/transfers/${transferId}/parts/1?uploadId=${session.uploadId}`, {
      method: "PUT",
      headers: { ...auth(sender.deviceToken, senderId), "Content-Length": String(encryptedPart.length) },
      body: encryptedPart,
    });
    expect(upload.status).toBe(200);
    const uploaded = await upload.json() as { etag: string };
    const resumed = await createRequest();
    expect(await resumed.json()).toEqual({ ...session, uploadedParts: [{ partNumber: 1, etag: uploaded.etag }] });
    expect((await bucket.list({ prefix: "partstates/" })).objects).toHaveLength(1);

    const manifest = {
      version: 1,
      transferId,
      senderRelayDeviceId: senderId,
      receiverRelayDeviceId: receiverId,
      createdAt: expiresAt - 3600,
      expiresAt,
      partSize: 8 * 1024 * 1024,
      partCount: 1,
      ciphertextSize: encryptedPart.length,
      encryption: "AES-256-GCM",
      metadataCiphertext: metadata("opaque"),
      metadataNonce: "AAAAAAAAAAAAAAAA",
      metadataTag: "AAAAAAAAAAAAAAAAAAAAAA",
    };
    const completeRequest = (value = manifest) => call(bucket, `/v1/transfers/${transferId}/complete`, {
      method: "POST", headers: { ...auth(sender.deviceToken, senderId), "Content-Type": "application/json" },
      body: JSON.stringify({ manifest: value, parts: [{ partNumber: 1, etag: uploaded.etag }] }),
    });
    expect((await completeRequest({ ...manifest, ciphertextSize: encryptedPart.length + 1 })).status).toBe(422);
    expect(await bucket.head(`inbox/${receiverId}/${transferId}.json`)).toBeNull();
    bucket.failInboxWrite = true;
    expect((await completeRequest()).status).toBe(500);
    const complete = await call(bucket, `/v1/transfers/${transferId}/complete`, {
      method: "POST",
      headers: { ...auth(sender.deviceToken, senderId), "Content-Type": "application/json" },
      body: JSON.stringify({ manifest, parts: [{ partNumber: 1, etag: uploaded.etag }] }),
    });
    expect(complete.status).toBe(200);
    expect((await bucket.list({ prefix: "partstates/" })).objects).toHaveLength(0);
    expect((await completeRequest()).status).toBe(200);
    expect((await completeRequest({ ...manifest, metadataCiphertext: metadata("changed") })).status).toBe(409);
    expect(MAX_PART_COUNT).toBe(10000);
    const oversized = await call(bucket, "/v1/transfers", {
      method: "POST", headers: { ...auth(sender.deviceToken, senderId), "Content-Type": "application/json" },
      body: JSON.stringify({ transferId, receiverRelayDeviceId: receiverId, partSize: 8388608, partCount: 10001, expiresAt }),
    });
    expect(oversized.status).toBe(422);
    expect(isManifest({ ...manifest, partCount: 2 })).toBe(false);

    const inbox = await call(bucket, "/v1/inbox", { headers: auth(receiver.deviceToken, receiverId) });
    expect(inbox.status).toBe(200);
    expect((await inbox.json() as { items: unknown[] }).items).toHaveLength(1);

    const download = await call(bucket, `/v1/transfers/${transferId}/parts/1`, {
      headers: auth(receiver.deviceToken, receiverId),
    });
    expect(download.status).toBe(200);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(encryptedPart);

    await bucket.put(`inbox/${receiverId}/${transferId}.json`, JSON.stringify({ ...manifest, expiresAt: 1 }));
    expect((await call(bucket, `/v1/transfers/${transferId}/parts/1`, {
      headers: auth(receiver.deviceToken, receiverId),
    })).status).toBe(410);
    const expiredInbox = await call(bucket, "/v1/inbox", { headers: auth(receiver.deviceToken, receiverId) });
    expect((await expiredInbox.json() as { items: unknown[] }).items).toHaveLength(0);
    await bucket.put(`inbox/${receiverId}/${transferId}.json`, JSON.stringify(manifest));

    expect((await call(bucket, `/v1/transfers/${transferId}/ack`, {
      method: "POST", headers: auth(sender.deviceToken, senderId),
    })).status).toBe(404);
    bucket.failInboxDelete = true;
    expect((await call(bucket, `/v1/transfers/${transferId}/ack`, {
      method: "POST", headers: auth(receiver.deviceToken, receiverId),
    })).status).toBe(500);

    const ack = await call(bucket, `/v1/transfers/${transferId}/ack`, {
      method: "POST",
      headers: { ...auth(receiver.deviceToken, receiverId), "Content-Type": "application/json" },
      body: "{}",
    });
    expect(ack.status).toBe(200);
    expect((await call(bucket, `/v1/transfers/${transferId}/ack`, {
      method: "POST", headers: auth(receiver.deviceToken, receiverId),
    })).status).toBe(200);
    expect((await completeRequest()).status).toBe(200);

    const receipts = await call(bucket, "/v1/receipts", { headers: auth(sender.deviceToken, senderId) });
    expect((await receipts.json() as { items: Array<{ transferId: string }> }).items[0].transferId).toBe(transferId);
    const deleteReceipt = await call(bucket, `/v1/receipts/${transferId}`, {
      method: "DELETE",
      headers: auth(sender.deviceToken, senderId),
    });
    expect(deleteReceipt.status).toBe(204);
    expect((await call(bucket, `/v1/transfers/${transferId}/ack`, {
      method: "POST", headers: auth(receiver.deviceToken, receiverId),
    })).status).toBe(200);
    expect((await bucket.list({ prefix: "receipts/" })).objects).toHaveLength(0);
  });

  it("rejects device requests with a missing or invalid token", async () => {
    const bucket = new MemoryBucket();
    const response = await call(bucket, `/v1/devices/${receiverId}`, {
      headers: auth("wrong-token", senderId),
    });
    expect(response.status).toBe(401);
  });

  it("resumes an existing v1 upload and returns ordered, authenticated ETags", async () => {
    const bucket = new MemoryBucket();
    const register = async (relayDeviceId: string) => {
      const response = await call(bucket, "/v1/register", {
        method: "POST", headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ relayDeviceId }),
      });
      return (await response.json() as { deviceToken: string }).deviceToken;
    };
    const token = await register(senderId);
    await register(receiverId);
    const createdAt = Math.floor(Date.now() / 1000);
    const request = {
      transferId, receiverRelayDeviceId: receiverId, partSize: PART_SIZE, partCount: 4, expiresAt: createdAt + 3600,
    };
    const key = `transfers/${senderId}/${transferId}.json`;
    await bucket.put(key, JSON.stringify({
      version: 1, ...request, senderRelayDeviceId: senderId, createdAt, uploadId: "existing",
      objectKey: `blobs/${receiverId}/${transferId}.bin`, parts: { 4: "four", 1: "one", 2: "two" },
    }));
    const resume = (authToken: string) => call(bucket, "/v1/transfers", {
      method: "POST", headers: auth(authToken, senderId), body: JSON.stringify(request),
    });
    expect((await resume("incorrect")).status).toBe(401);
    expect(await (await resume(token)).json()).toMatchObject({
      transferId, uploadId: "existing", createdAt, expiresAt: request.expiresAt,
      uploadedParts: [{ partNumber: 1, etag: "one" }, { partNumber: 2, etag: "two" }, { partNumber: 4, etag: "four" }],
    });
  });

  it("preserves a published blob when cleaning stale upload state and retries failed deletes", async () => {
    const bucket = new MemoryBucket();
    const blob = `blobs/${receiverId}/${transferId}.bin`;
    const state = `transfers/${senderId}/${transferId}.json`;
    const shard = `partstates/${senderId}/${transferId}/0.json`;
    const inbox = `inbox/${receiverId}/${transferId}.json`;
    const now = Math.floor(Date.now() / 1000);
    const manifest = {
      version: 1, transferId, senderRelayDeviceId: senderId, receiverRelayDeviceId: receiverId,
      createdAt: now, expiresAt: now + 3600, partCount: 1, partSize: PART_SIZE,
      encryption: "AES-256-GCM", ciphertextSize: 16, metadataCiphertext: "opaque",
      metadataNonce: "A".repeat(16), metadataTag: "A".repeat(22),
    };
    await bucket.put(blob, new Uint8Array(16));
    await bucket.put(inbox, JSON.stringify(manifest));
    await bucket.put(state, JSON.stringify({
      ...manifest, expiresAt: 1, objectKey: blob, uploadId: "old", parts: {}, partShards: 1,
    }));
    await bucket.put(shard, "{}");
    bucket.failDelete = shard;
    await expect(cleanupExpired(env(bucket))).rejects.toThrow("deferred");
    expect(await bucket.head(state)).not.toBeNull();
    await cleanupExpired(env(bucket));
    expect(await bucket.head(state)).toBeNull();
    expect(await bucket.head(shard)).toBeNull();
    expect(await bucket.head(blob)).not.toBeNull();
    expect(await bucket.head(inbox)).not.toBeNull();

    await bucket.put(inbox, JSON.stringify({ ...manifest, expiresAt: 1 }));
    bucket.failDelete = blob;
    await expect(cleanupExpired(env(bucket))).rejects.toThrow("deferred");
    expect(await bucket.head(inbox)).not.toBeNull();
    await cleanupExpired(env(bucket));
    expect(await bucket.head(blob)).toBeNull();
    expect(await bucket.head(inbox)).toBeNull();
  });

  it("cleans beyond the first page and expires receipts and acknowledgement markers", async () => {
    const bucket = new MemoryBucket();
    const now = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 205; i++) {
      const key = String(i).padStart(3, "0");
      await bucket.put(`transfers/sender/${key}.json`, JSON.stringify({ expiresAt: i < 200 ? now + 3600 : now - 1 }));
      await bucket.put(`receipts/sender/${key}.json`, JSON.stringify({ deliveredAt: i < 200 ? now : 1 }));
      await bucket.put(`acknowledgements/receiver/${key}.json`, JSON.stringify({ receipt: { deliveredAt: i < 200 ? now : 1 } }));
      await bucket.put(`inbox/receiver/${key}.json`, "{}");
    }
    await worker.scheduled({}, env(bucket));
    expect((await bucket.list({ prefix: "inbox/" })).objects).toHaveLength(205 - 24);
    expect((await bucket.list({ prefix: "transfers/" })).objects).toHaveLength(205);
    for (let pass = 1; pass < 26; pass++) await cleanupExpired(env(bucket));
    for (const prefix of ["transfers/", "receipts/", "acknowledgements/"]) {
      expect((await bucket.list({ prefix })).objects).toHaveLength(200);
    }
    expect((await bucket.list({ prefix: "inbox/" })).objects).toHaveLength(0);
    await worker.scheduled({}, env(bucket));
    expect((await bucket.list({ prefix: "transfers/" })).objects).toHaveLength(200);
  });
});
