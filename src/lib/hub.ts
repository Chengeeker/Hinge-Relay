import type { PresenceRecord, PresenceSnapshotItem } from "../types";
import {
  isFiniteInteger,
  isOpaquePayload,
  isPeerList,
  isSafeId,
  isSignalId,
  MAX_HUB_FRAME_BYTES,
  MAX_PRESENCE_PAYLOAD,
  MAX_SIGNAL_PAYLOAD,
} from "./validation";

export type HubClientMessage =
  | { type: "presence"; seq: number; payload: string }
  | { type: "subscribe"; peers: string[] }
  | { type: "query"; peers: string[] }
  | { type: "signal"; to: string; signalId: string; payload: string }
  | { type: "ping" };

export function parseHubMessage(raw: unknown): HubClientMessage | null {
  if (typeof raw !== "string") return null;
  if (raw === "ping") return { type: "ping" };
  if (raw.length > MAX_HUB_FRAME_BYTES) return null;
  let msg: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    msg = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  switch (msg.type) {
    case "ping":
      return { type: "ping" };
    case "presence":
      if (!isFiniteInteger(msg.seq, 0, Number.MAX_SAFE_INTEGER) ||
          !isOpaquePayload(msg.payload, MAX_PRESENCE_PAYLOAD)) return null;
      return { type: "presence", seq: msg.seq, payload: msg.payload };
    case "subscribe":
      if (!isPeerList(msg.peers)) return null;
      return { type: "subscribe", peers: [...new Set(msg.peers)] };
    case "query":
      if (!isPeerList(msg.peers)) return null;
      return { type: "query", peers: [...new Set(msg.peers)] };
    case "signal":
      if (!isSafeId(msg.to) || !isSignalId(msg.signalId) ||
          !isOpaquePayload(msg.payload, MAX_SIGNAL_PAYLOAD)) return null;
      return { type: "signal", to: msg.to, signalId: msg.signalId, payload: msg.payload };
    default:
      return null;
  }
}

export function buildSnapshotItem(online: boolean, record: PresenceRecord | null): PresenceSnapshotItem {
  return {
    online,
    lastSeen: record?.lastSeen ?? null,
    seq: record?.seq ?? null,
    payload: record?.payload ?? null,
  };
}

export function formatSnapshot(peers: Record<string, PresenceSnapshotItem>): string {
  return JSON.stringify({ type: "snapshot", serverTime: Date.now(), peers });
}

export function formatPeerUpdate(
  relayDeviceId: string,
  online: boolean,
  record: PresenceRecord | null,
): string {
  return JSON.stringify({
    type: "peer_update",
    relayDeviceId,
    online,
    lastSeen: record?.lastSeen ?? Date.now(),
    seq: record?.seq ?? null,
    payload: record?.payload ?? null,
  });
}

export function formatSignal(
  from: string,
  signalId: string,
  payload: string,
): string {
  return JSON.stringify({ type: "signal", from, signalId, payload, ts: Date.now() });
}

export function formatSignalAck(signalId: string, delivered: boolean): string {
  return JSON.stringify({ type: "signal_ack", signalId, delivered });
}

export function parseQueryPeers(raw: string | null | undefined): string[] | null {
  if (!raw) return [];
  const peers = raw.split(",").map((part) => part.trim()).filter(Boolean);
  return isPeerList(peers) ? [...new Set(peers)] : null;
}

export function mergePresenceRecord(
  current: PresenceRecord | null,
  relayDeviceId: string,
  seq: number,
  payload: string,
  now = Date.now(),
): { record: PresenceRecord; updated: boolean } {
  if (current && seq < current.seq) {
    return { record: { ...current, lastSeen: now }, updated: false };
  }
  return {
    record: { relayDeviceId, lastSeen: now, seq, payload },
    updated: true,
  };
}

export const PRESENCE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
