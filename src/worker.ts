import { DurableObject } from "cloudflare:workers";
import { cleanupExpired, fetchRelay } from "./index";
import { authenticateDevice, readDevice, verifyHexKey } from "./lib/auth";
import {
  buildSnapshotItem,
  formatPeerUpdate,
  formatSignal,
  formatSignalAck,
  formatSnapshot,
  mergePresenceRecord,
  parseHubMessage,
  parseQueryPeers,
} from "./lib/hub";
import { isDesktopAck, isSafeId, MAX_DESKTOP_FRAME_BYTES } from "./lib/validation";
import type { Env, PresenceRecord, PresenceSnapshotItem } from "./types";

const reject = (status: number) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store" } });

const isOpen = (ws: WebSocket) => ws.readyState === 1;

function safeClose(ws: WebSocket, code = 1000, reason = "Disconnected"): void {
  try {
    ws.close(code, reason);
  } catch {
    // Already disconnected.
  }
}

type PresenceAttachment = {
  role: "presence";
  deviceId: string;
  connectedAt: number;
  lastSeen: number;
};

type DesktopAttachment = {
  role: "desktop-host" | "desktop-phone";
  scope: string; // "legacy" or host relayDeviceId
  pairId: string;
  paired: boolean;
};

type HubAttachment = PresenceAttachment | DesktopAttachment;

function isWebSocketUpgrade(request: Request): boolean {
  return request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket";
}

function forwardToHub(env: Env, internalPath: string, headers: Record<string, string>): Promise<Response> {
  if (!env.HUB) return Promise.resolve(reject(404));
  const hub = env.HUB.get(env.HUB.idFromName("hub"));
  return hub.fetch(`https://hub.internal${internalPath}`, { headers });
}

export async function fetchUnifiedRelay(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/v1/host" || url.pathname === "/v1/phone") {
    if (url.protocol !== "https:" || url.search || request.headers.has("Origin") || !isWebSocketUpgrade(request)) {
      return reject(404);
    }
    const role = url.pathname === "/v1/host" ? "host" : "phone";
    const key = role === "host" ? env.HOST_KEY : env.PHONE_KEY;
    if (!verifyHexKey(request, key)) return reject(401);
    return forwardToHub(env, `/internal/desktop/${role}`, {
      Upgrade: "websocket",
      "X-Hinge-Internal-Scope": "legacy",
    });
  }

  if (url.pathname === "/v1/presence" && isWebSocketUpgrade(request)) {
    const device = await authenticateDevice(request, env);
    if (!device) return reject(401);
    return forwardToHub(env, "/internal/presence", {
      Upgrade: "websocket",
      "X-Hinge-Internal-Device": device.relayDeviceId,
    });
  }

  if (url.pathname === "/v1/desktop/host" && isWebSocketUpgrade(request)) {
    const device = await authenticateDevice(request, env);
    if (!device) return reject(401);
    return forwardToHub(env, "/internal/desktop/host", {
      Upgrade: "websocket",
      "X-Hinge-Internal-Scope": device.relayDeviceId,
    });
  }

  if (url.pathname === "/v1/desktop/phone" && isWebSocketUpgrade(request)) {
    const device = await authenticateDevice(request, env);
    if (!device) return reject(401);
    const target = url.searchParams.get("target") ?? "";
    if (!isSafeId(target)) return reject(422);
    if (!(await readDevice(env, target))) return reject(404);
    return forwardToHub(env, "/internal/desktop/phone", {
      Upgrade: "websocket",
      "X-Hinge-Internal-Scope": target,
      "X-Hinge-Internal-Device": device.relayDeviceId,
    });
  }

  return fetchRelay(request, env);
}

export class HingeRelayHub extends DurableObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keepalives stay in Cloudflare's edge runtime without waking the DO.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/internal/presence") {
      const deviceId = request.headers.get("X-Hinge-Internal-Device") ?? "";
      if (!isSafeId(deviceId)) return reject(400);
      if (isWebSocketUpgrade(request)) {
        return this.acceptPresence(deviceId);
      }
      const peers = parseQueryPeers(url.searchParams.get("peers"));
      if (peers === null) return reject(422);
      const snapshot = await this.buildSnapshot(peers);
      return new Response(JSON.stringify({ serverTime: Date.now(), peers: snapshot }), {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }

    if (url.pathname === "/internal/desktop/host" || url.pathname === "/internal/desktop/phone") {
      const scope = request.headers.get("X-Hinge-Internal-Scope") ?? "";
      if (!scope) return reject(400);
      const isHost = url.pathname.endsWith("/host");
      return this.acceptDesktop(isHost, scope);
    }

    return reject(404);
  }

  private async acceptPresence(deviceId: string): Promise<Response> {
    // Replace any previous presence socket for the same device cleanly.
    for (const existing of this.ctx.getWebSockets(`p:${deviceId}`)) {
      safeClose(existing, 4000, "Replaced by new connection");
    }
    const [client, server] = Object.values(new WebSocketPair());
    const now = Date.now();
    this.ctx.acceptWebSocket(server, ["presence", `p:${deviceId}`]);
    const attachment: PresenceAttachment = { role: "presence", deviceId, connectedAt: now, lastSeen: now };
    server.serializeAttachment(attachment);

    const record = await this.touchPresence(deviceId, now);
    await this.broadcastPeerUpdate(deviceId, true, record);
    return new Response(null, { status: 101, webSocket: client });
  }

  private acceptDesktop(isHost: boolean, scope: string): Response {
    const hostTag = `dh:${scope}`;
    const phoneTag = `dp:${scope}`;
    const host = this.ctx.getWebSockets(hostTag).find(isOpen);
    if (isHost && host) return reject(409);
    if (!isHost && !host) return reject(503);
    if (!isHost) {
      const hostAtt = host!.deserializeAttachment() as DesktopAttachment;
      if (hostAtt.paired || this.ctx.getWebSockets(phoneTag).some(isOpen)) return reject(409);
    }

    const [client, server] = Object.values(new WebSocketPair());
    server.binaryType = "arraybuffer";
    const role = isHost ? "desktop-host" : "desktop-phone";
    const pairId = isHost ? crypto.randomUUID() : (host!.deserializeAttachment() as DesktopAttachment).pairId;
    this.ctx.acceptWebSocket(server, [role, isHost ? hostTag : phoneTag]);
    const attachment: DesktopAttachment = { role, scope, pairId, paired: !isHost };
    server.serializeAttachment(attachment);

    if (!isHost) {
      const hostAtt = host!.deserializeAttachment() as DesktopAttachment;
      host!.serializeAttachment({ ...hostAtt, paired: true });
      try {
        host!.send("ready");
        server.send("ready");
      } catch {
        safeClose(server);
        safeClose(host!);
        return reject(503);
      }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  private desktopPeer(ws: WebSocket, att: DesktopAttachment): WebSocket | undefined {
    const peerTag = att.role === "desktop-host" ? `dp:${att.scope}` : `dh:${att.scope}`;
    return this.ctx.getWebSockets(peerTag).find((other) => {
      if (!isOpen(other)) return false;
      const otherAtt = other.deserializeAttachment() as DesktopAttachment;
      return otherAtt.pairId === att.pairId;
    });
  }

  private async touchPresence(deviceId: string, now: number): Promise<PresenceRecord> {
    const existing = await this.ctx.storage.get<PresenceRecord>(`state:${deviceId}`);
    const next: PresenceRecord = existing
      ? { ...existing, lastSeen: now }
      : { relayDeviceId: deviceId, lastSeen: now, seq: 0, payload: null };
    await this.ctx.storage.put(`state:${deviceId}`, next);
    return next;
  }

  private async buildSnapshot(peers: string[]): Promise<Record<string, PresenceSnapshotItem>> {
    const result: Record<string, PresenceSnapshotItem> = {};
    for (const peerId of peers) {
      const online = this.ctx.getWebSockets(`p:${peerId}`).some(isOpen);
      const record = await this.ctx.storage.get<PresenceRecord>(`state:${peerId}`) ?? null;
      result[peerId] = buildSnapshotItem(online, record);
    }
    return result;
  }

  private async setSubscriptions(deviceId: string, peers: string[]): Promise<void> {
    const prev = await this.ctx.storage.get<string[]>(`subs:${deviceId}`) ?? [];
    for (const oldPeer of prev) {
      if (peers.includes(oldPeer)) continue;
      const watchers = await this.ctx.storage.get<string[]>(`watch:${oldPeer}`) ?? [];
      const next = watchers.filter((id) => id !== deviceId);
      if (next.length) await this.ctx.storage.put(`watch:${oldPeer}`, next);
      else await this.ctx.storage.delete(`watch:${oldPeer}`);
    }
    for (const peer of peers) {
      const watchers = await this.ctx.storage.get<string[]>(`watch:${peer}`) ?? [];
      if (!watchers.includes(deviceId)) {
        watchers.push(deviceId);
        await this.ctx.storage.put(`watch:${peer}`, watchers);
      }
    }
    await this.ctx.storage.put(`subs:${deviceId}`, peers);
  }

  private async broadcastPeerUpdate(deviceId: string, online: boolean, record: PresenceRecord | null): Promise<void> {
    const watchers = await this.ctx.storage.get<string[]>(`watch:${deviceId}`) ?? [];
    if (!watchers.length) return;
    const frame = formatPeerUpdate(deviceId, online, record);
    for (const watcher of watchers) {
      if (watcher === deviceId) continue;
      for (const ws of this.ctx.getWebSockets(`p:${watcher}`)) {
        if (!isOpen(ws)) continue;
        try {
          ws.send(frame);
        } catch {
          // Will be cleaned up on close.
        }
      }
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = ws.deserializeAttachment() as HubAttachment | null;
    if (!att) {
      safeClose(ws);
      return;
    }

    if (att.role !== "presence") {
      const other = this.desktopPeer(ws, att);
      const isBinary = message instanceof ArrayBuffer && message.byteLength > 0 && message.byteLength <= MAX_DESKTOP_FRAME_BYTES;
      const isAck = att.role === "desktop-phone" && isDesktopAck(message);
      if (other && (isBinary || isAck)) {
        try {
          other.send(message);
          return;
        } catch {
          // Disconnect both peers below.
        }
      }
      await this.webSocketClose(ws);
      return;
    }

    const presence = att;
    const parsed = parseHubMessage(message);
    if (!parsed) {
      try { ws.send(JSON.stringify({ type: "error", code: "invalid_message" })); } catch { /* ignore */ }
      return;
    }

    const now = Date.now();
    ws.serializeAttachment({ ...presence, lastSeen: now });

    switch (parsed.type) {
      case "ping": {
        try { ws.send("pong"); } catch { /* ignore */ }
        break;
      }
      case "presence": {
        const current = await this.ctx.storage.get<PresenceRecord>(`state:${presence.deviceId}`) ?? null;
        const { record, updated } = mergePresenceRecord(current, presence.deviceId, parsed.seq, parsed.payload, now);
        await this.ctx.storage.put(`state:${presence.deviceId}`, record);
        if (updated) await this.broadcastPeerUpdate(presence.deviceId, true, record);
        break;
      }
      case "subscribe": {
        await this.setSubscriptions(presence.deviceId, parsed.peers);
        const snapshot = await this.buildSnapshot(parsed.peers);
        ws.send(formatSnapshot(snapshot));
        break;
      }
      case "query": {
        const snapshot = await this.buildSnapshot(parsed.peers);
        ws.send(formatSnapshot(snapshot));
        break;
      }
      case "signal": {
        const targetSockets = this.ctx.getWebSockets(`p:${parsed.to}`).filter(isOpen);
        let delivered = false;
        if (targetSockets.length) {
          const frame = formatSignal(presence.deviceId, parsed.signalId, parsed.payload);
          for (const target of targetSockets) {
            try {
              target.send(frame);
              delivered = true;
            } catch {
              // Ignore dead target socket.
            }
          }
        }
        ws.send(formatSignalAck(parsed.signalId, delivered));
        break;
      }
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const att = ws.deserializeAttachment() as HubAttachment | null;
    safeClose(ws);
    if (!att) return;
    if (att.role !== "presence") {
      const other = this.desktopPeer(ws, att);
      if (other) safeClose(other);
      return;
    }
    const presence = att;
    // Only notify offline if no newer socket for this device is still open.
    const stillOnline = this.ctx.getWebSockets(`p:${presence.deviceId}`).some((s) => s !== ws && isOpen(s));
    if (!stillOnline) {
      const record = await this.touchPresence(presence.deviceId, Date.now());
      await this.broadcastPeerUpdate(presence.deviceId, false, record);
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }
}

export default {
  fetch: (request: Request, env: Env, _ctx?: unknown) => fetchUnifiedRelay(request, env),
  scheduled: (_event: unknown, env: Env) => cleanupExpired(env),
};
