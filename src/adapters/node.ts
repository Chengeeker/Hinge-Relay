import { serve } from "@hono/node-server";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { resolve } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { cleanupExpired, fetchRelay } from "../index";
import { authenticateDevice, readDevice, verifyHexKey } from "../lib/auth";
import {
  buildSnapshotItem,
  formatPeerUpdate,
  formatSignal,
  formatSignalAck,
  formatSnapshot,
  mergePresenceRecord,
  parseHubMessage,
  parseQueryPeers,
} from "../lib/hub";
import { isDesktopAck, isSafeId, MAX_DESKTOP_FRAME_BYTES } from "../lib/validation";
import type { Env, HubNamespace, PresenceRecord, PresenceSnapshotItem } from "../types";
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

const textDecoder = new TextDecoder();
const rawToBuffer = (data: WebSocket.RawData): Uint8Array =>
  data instanceof Uint8Array ? data : Array.isArray(data) ? Buffer.concat(data) : new Uint8Array(data);
const rawToString = (data: WebSocket.RawData): string => textDecoder.decode(rawToBuffer(data));

class NodeHub {
  private readonly sockets = new Map<string, WebSocket>();
  private readonly states = new Map<string, PresenceRecord>();
  private readonly subscriptions = new Map<string, Set<string>>();
  private readonly desktopHosts = new Map<string, { ws: WebSocket; pairId: string; paired: boolean }>();
  private readonly desktopPhones = new Map<string, { ws: WebSocket; pairId: string }>();

  readonly namespace: HubNamespace = {
    idFromName: (name) => name,
    get: () => ({
      fetch: async (input) => {
        const url = new URL(typeof input === "string" ? input : input.url);
        const peers = parseQueryPeers(url.searchParams.get("peers"));
        if (peers === null) return new Response(null, { status: 422 });
        return new Response(JSON.stringify({ serverTime: Date.now(), peers: this.snapshot(peers) }), {
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      },
    }),
  };

  snapshot(peers: string[]): Record<string, PresenceSnapshotItem> {
    const out: Record<string, PresenceSnapshotItem> = {};
    for (const id of peers) {
      const ws = this.sockets.get(id);
      const online = ws !== undefined && ws.readyState === WebSocket.OPEN;
      out[id] = buildSnapshotItem(online, this.states.get(id) ?? null);
    }
    return out;
  }

  private broadcast(deviceId: string, online: boolean, record: PresenceRecord): void {
    const frame = formatPeerUpdate(deviceId, online, record);
    for (const [watcher, targets] of this.subscriptions) {
      if (watcher === deviceId || !targets.has(deviceId)) continue;
      const ws = this.sockets.get(watcher);
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(frame); } catch { /* ignore */ }
      }
    }
  }

  attachPresence(deviceId: string, ws: WebSocket): void {
    const prev = this.sockets.get(deviceId);
    if (prev && prev !== ws) {
      try { prev.close(4000, "Replaced by new connection"); } catch { /* ignore */ }
    }
    const now = Date.now();
    this.sockets.set(deviceId, ws);
    const current = this.states.get(deviceId);
    const record: PresenceRecord = current
      ? { ...current, lastSeen: now }
      : { relayDeviceId: deviceId, lastSeen: now, seq: 0, payload: null };
    this.states.set(deviceId, record);
    this.broadcast(deviceId, true, record);

    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      const parsed = parseHubMessage(rawToString(data));
      if (!parsed) {
        try { ws.send(JSON.stringify({ type: "error", code: "invalid_message" })); } catch { /* ignore */ }
        return;
      }
      const ts = Date.now();
      switch (parsed.type) {
        case "ping":
          try { ws.send("pong"); } catch { /* ignore */ }
          break;
        case "presence": {
          const merged = mergePresenceRecord(this.states.get(deviceId) ?? null, deviceId, parsed.seq, parsed.payload, ts);
          this.states.set(deviceId, merged.record);
          if (merged.updated) this.broadcast(deviceId, true, merged.record);
          break;
        }
        case "subscribe":
          this.subscriptions.set(deviceId, new Set(parsed.peers));
          ws.send(formatSnapshot(this.snapshot(parsed.peers)));
          break;
        case "query":
          ws.send(formatSnapshot(this.snapshot(parsed.peers)));
          break;
        case "signal": {
          const target = this.sockets.get(parsed.to);
          let delivered = false;
          if (target && target.readyState === WebSocket.OPEN) {
            try {
              target.send(formatSignal(deviceId, parsed.signalId, parsed.payload));
              delivered = true;
            } catch { /* ignore */ }
          }
          ws.send(formatSignalAck(parsed.signalId, delivered));
          break;
        }
      }
    });

    const onClose = () => {
      if (this.sockets.get(deviceId) !== ws) return;
      this.sockets.delete(deviceId);
      const prevState = this.states.get(deviceId);
      const record: PresenceRecord = prevState
        ? { ...prevState, lastSeen: Date.now() }
        : { relayDeviceId: deviceId, lastSeen: Date.now(), seq: 0, payload: null };
      this.states.set(deviceId, record);
      this.broadcast(deviceId, false, record);
    };
    ws.on("close", onClose);
    ws.on("error", onClose);
  }

  canAcceptDesktop(isHost: boolean, scope: string): number {
    const host = this.desktopHosts.get(scope);
    if (isHost && host && host.ws.readyState === WebSocket.OPEN) return 409;
    if (!isHost && (!host || host.ws.readyState !== WebSocket.OPEN)) return 503;
    const phone = this.desktopPhones.get(scope);
    if (!isHost && (host!.paired || (phone && phone.ws.readyState === WebSocket.OPEN))) return 409;
    return 101;
  }

  attachDesktop(isHost: boolean, scope: string, ws: WebSocket): void {
    const hostEntry = this.desktopHosts.get(scope);
    const pairId = isHost ? randomUUID() : hostEntry!.pairId;
    if (isHost) {
      this.desktopHosts.set(scope, { ws, pairId, paired: false });
    } else {
      this.desktopPhones.set(scope, { ws, pairId });
      hostEntry!.paired = true;
      try {
        hostEntry!.ws.send("ready");
        ws.send("ready");
      } catch {
        this.closeDesktopPair(scope, pairId);
        return;
      }
    }
    const getPeer = () => {
      if (isHost) {
        const phone = this.desktopPhones.get(scope);
        return phone && phone.pairId === pairId && phone.ws.readyState === WebSocket.OPEN ? phone.ws : undefined;
      }
      const host = this.desktopHosts.get(scope);
      return host && host.pairId === pairId && host.ws.readyState === WebSocket.OPEN ? host.ws : undefined;
    };
    ws.on("message", (data, isBinary) => {
      const peer = getPeer();
      if (!peer) { this.closeDesktopPair(scope, pairId); return; }
      if (isBinary) {
        const buf = rawToBuffer(data);
        if (buf.byteLength > 0 && buf.byteLength <= MAX_DESKTOP_FRAME_BYTES) {
          try { peer.send(buf, { binary: true }); return; } catch { /* fall through */ }
        }
      } else {
        const text = rawToString(data);
        if (!isHost && isDesktopAck(text)) {
          try { peer.send(text); return; } catch { /* fall through */ }
        }
      }
      this.closeDesktopPair(scope, pairId);
    });
    const onClose = () => this.closeDesktopPair(scope, pairId);
    ws.on("close", onClose);
    ws.on("error", onClose);
  }

  private closeDesktopPair(scope: string, pairId: string): void {
    const host = this.desktopHosts.get(scope);
    if (host?.pairId === pairId) {
      this.desktopHosts.delete(scope);
      try { host.ws.close(1000, "Desktop disconnected"); } catch { /* ignore */ }
    }
    const phone = this.desktopPhones.get(scope);
    if (phone?.pairId === pairId) {
      this.desktopPhones.delete(scope);
      try { phone.ws.close(1000, "Desktop disconnected"); } catch { /* ignore */ }
    }
  }
}

const hub = new NodeHub();
const env: Env = {
  BUCKET: bucket,
  HUB: hub.namespace,
  HOST_KEY: process.env.HOST_KEY,
  PHONE_KEY: process.env.PHONE_KEY,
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

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_DESKTOP_FRAME_BYTES });

function rejectUpgrade(socket: Socket, status: number): void {
  socket.write(`HTTP/1.1 ${status} Rejected\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

function toAuthRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const key of ["authorization", "x-hinge-relay-device"]) {
    const val = req.headers[key];
    if (typeof val === "string") headers.set(key, val);
  }
  return new Request(`http://${hostname}:${port}${req.url ?? "/"}`, { headers });
}

server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
  void (async () => {
    const url = new URL(req.url ?? "/", `http://${hostname}:${port}`);
    const authReq = toAuthRequest(req);

    if (url.pathname === "/v1/presence") {
      const device = await authenticateDevice(authReq, env);
      if (!device) return rejectUpgrade(socket, 401);
      wss.handleUpgrade(req, socket, head, (ws) => hub.attachPresence(device.relayDeviceId, ws));
      return;
    }

    if (url.pathname === "/v1/host" || url.pathname === "/v1/phone") {
      if (url.search || req.headers.origin) return rejectUpgrade(socket, 404);
      const isHost = url.pathname === "/v1/host";
      if (!verifyHexKey(authReq, isHost ? env.HOST_KEY : env.PHONE_KEY)) return rejectUpgrade(socket, 401);
      const code = hub.canAcceptDesktop(isHost, "legacy");
      if (code !== 101) return rejectUpgrade(socket, code);
      wss.handleUpgrade(req, socket, head, (ws) => hub.attachDesktop(isHost, "legacy", ws));
      return;
    }

    if (url.pathname === "/v1/desktop/host" || url.pathname === "/v1/desktop/phone") {
      const device = await authenticateDevice(authReq, env);
      if (!device) return rejectUpgrade(socket, 401);
      const isHost = url.pathname.endsWith("/host");
      const scope = isHost ? device.relayDeviceId : (url.searchParams.get("target") ?? "");
      if (!isHost && (!isSafeId(scope) || !(await readDevice(env, scope)))) {
        return rejectUpgrade(socket, isSafeId(scope) ? 404 : 422);
      }
      const code = hub.canAcceptDesktop(isHost, scope);
      if (code !== 101) return rejectUpgrade(socket, code);
      wss.handleUpgrade(req, socket, head, (ws) => hub.attachDesktop(isHost, scope, ws));
      return;
    }

    rejectUpgrade(socket, 404);
  })().catch(() => rejectUpgrade(socket, 500));
});

function shutdown() {
  clearInterval(timer);
  wss.close();
  server.close(async () => {
    await cleaning;
    bucket.close();
  });
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
