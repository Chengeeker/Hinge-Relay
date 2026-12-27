import { describe, expect, it } from "vitest";
import {
  buildSnapshotItem,
  formatPeerUpdate,
  formatSignal,
  formatSignalAck,
  formatSnapshot,
  mergePresenceRecord,
  parseHubMessage,
  parseQueryPeers,
} from "../src/lib/hub";
import {
  isDesktopAck,
  isHex64Key,
  MAX_HUB_FRAME_BYTES,
  MAX_PRESENCE_PAYLOAD,
  MAX_PRESENCE_PEERS,
  MAX_SIGNAL_PAYLOAD,
} from "../src/lib/validation";

const peerA = "peer-device-aaaa";
const peerB = "peer-device-bbbb";

describe("Hinge Relay Hub protocol", () => {
  it("parses valid hub messages and rejects malformed or oversized payloads", () => {
    expect(parseHubMessage("ping")).toEqual({ type: "ping" });
    expect(parseHubMessage(JSON.stringify({ type: "ping" }))).toEqual({ type: "ping" });
    expect(parseHubMessage(JSON.stringify({ type: "presence", seq: 3, payload: "opaque-b64" })))
      .toEqual({ type: "presence", seq: 3, payload: "opaque-b64" });
    expect(parseHubMessage(JSON.stringify({ type: "subscribe", peers: [peerA, peerA, peerB] })))
      .toEqual({ type: "subscribe", peers: [peerA, peerB] });
    expect(parseHubMessage(JSON.stringify({ type: "query", peers: [peerB] })))
      .toEqual({ type: "query", peers: [peerB] });
    expect(parseHubMessage(JSON.stringify({ type: "signal", to: peerB, signalId: "sig-1", payload: "enc" })))
      .toEqual({ type: "signal", to: peerB, signalId: "sig-1", payload: "enc" });

    expect(parseHubMessage("x".repeat(MAX_HUB_FRAME_BYTES + 1))).toBeNull();
    expect(parseHubMessage("{not-json")).toBeNull();
    expect(parseHubMessage(JSON.stringify({ type: "presence", seq: -1, payload: "a" }))).toBeNull();
    expect(parseHubMessage(JSON.stringify({ type: "presence", seq: 1, payload: "a".repeat(MAX_PRESENCE_PAYLOAD + 1) }))).toBeNull();
    expect(parseHubMessage(JSON.stringify({ type: "subscribe", peers: Array(MAX_PRESENCE_PEERS + 1).fill(peerA) }))).toBeNull();
    expect(parseHubMessage(JSON.stringify({ type: "subscribe", peers: ["bad"] }))).toBeNull();
    expect(parseHubMessage(JSON.stringify({ type: "signal", to: peerB, signalId: "bad id!", payload: "enc" }))).toBeNull();
    expect(parseHubMessage(JSON.stringify({ type: "signal", to: peerB, signalId: "ok", payload: "a".repeat(MAX_SIGNAL_PAYLOAD + 1) }))).toBeNull();
    expect(parseHubMessage(JSON.stringify({ type: "unknown" }))).toBeNull();
  });

  it("merges presence monotonically by seq while refreshing lastSeen", () => {
    const first = mergePresenceRecord(null, peerA, 2, "p2", 1000);
    expect(first.updated).toBe(true);
    expect(first.record).toEqual({ relayDeviceId: peerA, lastSeen: 1000, seq: 2, payload: "p2" });

    const stale = mergePresenceRecord(first.record, peerA, 1, "p1", 2000);
    expect(stale.updated).toBe(false);
    expect(stale.record).toEqual({ relayDeviceId: peerA, lastSeen: 2000, seq: 2, payload: "p2" });

    const newer = mergePresenceRecord(stale.record, peerA, 3, "p3", 3000);
    expect(newer.updated).toBe(true);
    expect(newer.record).toEqual({ relayDeviceId: peerA, lastSeen: 3000, seq: 3, payload: "p3" });
  });

  it("formats snapshots, peer updates, signals, and query peers", () => {
    const record = { relayDeviceId: peerA, lastSeen: 5000, seq: 4, payload: "enc-payload" };
    const snap = JSON.parse(formatSnapshot({ [peerA]: buildSnapshotItem(true, record) }));
    expect(snap.type).toBe("snapshot");
    expect(snap.peers[peerA]).toEqual({ online: true, lastSeen: 5000, seq: 4, payload: "enc-payload" });

    const update = JSON.parse(formatPeerUpdate(peerA, false, record));
    expect(update).toEqual({ type: "peer_update", relayDeviceId: peerA, online: false, lastSeen: 5000, seq: 4, payload: "enc-payload" });

    const sig = JSON.parse(formatSignal(peerA, "s1", "cipher"));
    expect(sig).toMatchObject({ type: "signal", from: peerA, signalId: "s1", payload: "cipher" });
    expect(JSON.parse(formatSignalAck("s1", true))).toEqual({ type: "signal_ack", signalId: "s1", delivered: true });

    expect(parseQueryPeers(`${peerA}, ${peerB}, ${peerA}`)).toEqual([peerA, peerB]);
    expect(parseQueryPeers("")).toEqual([]);
    expect(parseQueryPeers("bad")).toBeNull();
  });

  it("validates desktop tunnel keys and ack frames", () => {
    expect(isHex64Key("a".repeat(64))).toBe(true);
    expect(isHex64Key("A".repeat(64))).toBe(false);
    expect(isHex64Key("a".repeat(63))).toBe(false);
    expect(isDesktopAck("ack:131072")).toBe(true);
    expect(isDesktopAck("ack:0")).toBe(false);
    expect(isDesktopAck("ack:131072x")).toBe(false);
  });
});
