import type { Env, RelayManifest, TransferRecord, UploadedPart } from "../types";

export const deviceKey = (id: string) => `devices/${id}.json`;
export const transferKey = (sender: string, id: string) => `transfers/${sender}/${id}.json`;
export const blobKey = (receiver: string, id: string) => `blobs/${receiver}/${id}.bin`;
export const inboxKey = (receiver: string, id: string) => `inbox/${receiver}/${id}.json`;
export const receiptKey = (sender: string, id: string) => `receipts/${sender}/${id}.json`;
export const acknowledgementKey = (receiver: string, id: string) => `acknowledgements/${receiver}/${id}.json`;
export const inviteKey = (hash: string) => `invites/${hash}.json`;
export const inviteUsedKey = (hash: string) => `inviteused/${hash}.json`;
export const adminTicketKey = (hash: string) => `admintickets/${hash}.json`;
export const adminTicketUsedKey = (hash: string) => `adminticketused/${hash}.json`;
export const adminSessionKey = (hash: string) => `adminsessions/${hash}.json`;
export async function readJson<T>(env: Env, key: string): Promise<T | null> {
  const object = await env.BUCKET.get(key);
  if (!object) return null;
  try {
    return await object.json<T>();
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
    return null;
  }
}

export async function writeJson(env: Env, key: string, value: unknown): Promise<void> {
  await env.BUCKET.put(key, JSON.stringify(value), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
}

export async function insertJson(env: Env, key: string, value: unknown): Promise<boolean> {
  return (await env.BUCKET.put(key, JSON.stringify(value), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
    onlyIf: { etagDoesNotMatch: "*" },
  })) !== null;
}

// Sequential clients rotate writes across a bounded number of keys. This also
// avoids rewriting a growing array of up to 10,000 ETags on every block.
export const MAX_PART_SHARDS = 8;

function shardKeys(record: TransferRecord): string[] {
  const count = record.partShards ?? 0;
  if (!Number.isInteger(count) || count < 0 || count > MAX_PART_SHARDS) throw new Error("invalid part state");
  return Array.from({ length: count }, (_, index) =>
    `partstates/${record.senderRelayDeviceId}/${record.transferId}/${index}.json`);
}

export async function recordPart(env: Env, record: TransferRecord, part: UploadedPart): Promise<void> {
  const keys = shardKeys(record);
  if (!keys.length) {
    record.parts[String(part.partNumber)] = part.etag;
    await writeJson(env, transferKey(record.senderRelayDeviceId, record.transferId), record);
    return;
  }
  const key = keys[(part.partNumber - 1) % keys.length];
  const parts = await readJson<Record<string, string>>(env, key) ?? {};
  if (parts[String(part.partNumber)] === part.etag) return;
  parts[String(part.partNumber)] = part.etag;
  await writeJson(env, key, parts);
}

export async function uploadedParts(env: Env, record: TransferRecord): Promise<UploadedPart[]> {
  const shards = await Promise.all(shardKeys(record).map(key => readJson<Record<string, string>>(env, key)));
  const parts: Record<string, string> = Object.assign({}, record.parts, ...shards);
  return Object.entries(parts)
    .map(([partNumber, etag]) => ({ partNumber: Number(partNumber), etag }))
    .sort((a, b) => a.partNumber - b.partNumber);
}

export async function removeTransfer(env: Env, record: TransferRecord): Promise<void> {
  // Keep the index until every shard is removed, so cleanup can resume.
  await Promise.all(shardKeys(record).map(key => env.BUCKET.delete(key)));
  await env.BUCKET.delete(transferKey(record.senderRelayDeviceId, record.transferId));
}

export async function readTransfer(env: Env, sender: string, id: string): Promise<TransferRecord | null> {
  return readJson<TransferRecord>(env, transferKey(sender, id));
}

export async function readManifest(env: Env, receiver: string, id: string): Promise<RelayManifest | null> {
  return readJson<RelayManifest>(env, inboxKey(receiver, id));
}
