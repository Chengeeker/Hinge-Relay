import type { Acknowledgement, Env, Receipt, RelayManifest, TransferRecord } from "../types";
import { blobKey, inboxKey, insertJson, readJson, readManifest, removeTransfer, transferKey, writeJson } from "./r2";
import { isManifest, isSafeId, isTransferId, ttlHours } from "./validation";

const progressKey = "maintenance/progress.json";
const claims = "maintenance/requests/";

// A token holder can start at most one cleanup per minute, even across distinct
// edge instances. Old claims are swept in the same bounded job.
export async function claimCleanup(env: Env): Promise<boolean> {
  const minute = Math.floor(Date.now() / 60000);
  return insertJson(env, `${claims}${minute}.json`, { minute });
}

async function expireTransfer(env: Env, key: string, now: number): Promise<void> {
  const record = await readJson<TransferRecord>(env, key);
  if (!record) {
    await env.BUCKET.delete(key);
    return;
  }
  if (!Number.isSafeInteger(record.expiresAt)) throw new Error("invalid transfer expiration");
  if (record.expiresAt > now) return;
  if (!record.objectKey && !record.uploadId) {
    await env.BUCKET.delete(key);
    return;
  }
  // An expired record must never be able to select arbitrary object keys.
  const { senderRelayDeviceId: sender, receiverRelayDeviceId: receiver, transferId: id } = record;
  if (!isSafeId(sender) || !isSafeId(receiver) || !isTransferId(id) ||
      transferKey(sender, id) !== key || blobKey(receiver, id) !== record.objectKey || !record.uploadId) {
    throw new Error("invalid upload state");
  }
  const manifest = await readManifest(env, receiver, id);
  if (manifest) {
    // A published object belongs to the inbox. A previous state cleanup may
    // have failed after publication, so retire only that leftover index.
    if (manifest.senderRelayDeviceId !== sender || manifest.transferId !== id ||
        manifest.receiverRelayDeviceId !== receiver) throw new Error("inbox ownership mismatch");
  } else {
    const blob = await env.BUCKET.head(record.objectKey);
    if (blob) {
      // Recover an interrupted complete that never published its manifest.
      if (blob.customMetadata?.relaySender !== sender || blob.customMetadata?.relayTransfer !== id) {
        throw new Error("object ownership mismatch");
      }
      await env.BUCKET.delete(record.objectKey);
    } else {
      try {
        await env.BUCKET.resumeMultipartUpload(record.objectKey, record.uploadId).abort();
      } catch (cause) {
        // R2 may have already aborted it by lifecycle policy. Keep the index
        // on all other errors, so a later pass can retry the same cleanup.
        if (!/NoSuchUpload|upload (?:not found|does not exist)/i.test(String(cause))) throw cause;
      }
    }
  }
  await removeTransfer(env, record);
}

async function expireInbox(env: Env, key: string, now: number): Promise<void> {
  const manifest = await readJson<RelayManifest>(env, key);
  if (isManifest(manifest)) {
    if (manifest.expiresAt > now) return;
    if (inboxKey(manifest.receiverRelayDeviceId, manifest.transferId) !== key) throw new Error("inbox key mismatch");
    await env.BUCKET.delete(blobKey(manifest.receiverRelayDeviceId, manifest.transferId));
  }
  await env.BUCKET.delete(key);
}

export async function cleanupExpired(env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const ttl = ttlHours(env.DEFAULT_TTL_HOURS) * 3600;
  const prior = await readJson<Record<string, string>>(env, progressKey);
  const progress: Record<string, string> = {};
  let failed = false;
  // One bounded page per prefix, with independent progress. A persistent
  // failure cannot starve unrelated keys. Failed objects remain for the
  // next sweep. A failed page listing resets its cursor (e.g. stale cursor).
  for (const prefix of ["inbox/", "transfers/", "receipts/", "acknowledgements/", "invites/", "inviteused/", "admintickets/", "adminticketused/", "adminsessions/", "clipboard/", claims]) {
    try {
      const listed = await env.BUCKET.list({
        prefix, limit: prefix === "transfers/" ? 8 : 24, cursor: prior?.[prefix],
      });
      if (listed.truncated && listed.cursor) progress[prefix] = listed.cursor;
      for (const { key, uploaded } of listed.objects) {
        try {
          if (prefix === "inbox/") await expireInbox(env, key, now);
          else if (prefix === "transfers/") await expireTransfer(env, key, now);
          else if (prefix === "invites/" || prefix === "inviteused/" || prefix === "admintickets/" || prefix === "adminticketused/" || prefix === "adminsessions/") {
            const stored = await readJson<{ expiresAt?: number }>(env, key);
            if (!stored || !Number.isFinite(stored.expiresAt) || Number(stored.expiresAt) <= now) {
              await env.BUCKET.delete(key);
            }
          } else if (prefix === "clipboard/" || prefix === claims) {
            const age = prefix === claims ? 120 : 3600;
            if (uploaded.getTime() <= (now - age) * 1000) await env.BUCKET.delete(key);
          } else {
            const stored = await readJson<Receipt | Acknowledgement>(env, key);
            const receipt = stored && ("receipt" in stored ? stored.receipt : stored);
            if (!receipt || !Number.isFinite(receipt.deliveredAt) || receipt.deliveredAt + ttl <= now) {
              await env.BUCKET.delete(key);
            }
          }
        } catch {
          failed = true;
        }
      }
    } catch {
      failed = true;
    }
  }
  if (Object.keys(progress).length) await writeJson(env, progressKey, progress);
  else if (prior) await env.BUCKET.delete(progressKey);
  if (failed) throw new Error("Some cleanup operations were deferred to the next sweep");
}
