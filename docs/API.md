# Hinge Cloud Relay API v1

All authenticated calls use:

```http
Authorization: Bearer <deviceToken>
X-Hinge-Relay-Device: <opaqueRelayDeviceId>
```

`GET /v1/health` is unauthenticated. `POST /v1/register` uses the deployment-only admin bearer token (minimum 8 characters) and returns a device token once. A successful health response intentionally does not disclose whether the admin secret is configured.

Registration auth failures are distinguishable: `503` with code `admin_token_not_configured` means the Worker Secret is missing or shorter than 8 characters; `401` with code `admin_auth_failed` means the submitted token is missing or does not match. Eight characters is only the enforced floor; use a randomly generated token (16+ characters recommended), not a human-chosen short password. After adding or changing the secret in the Cloudflare dashboard, deploy the Worker before registering.

## Unified Relay 3.0 (API v1 compatible)

`GET /v1/health` reports `relayVersion: "3.0.0"`, `apiVersion: 1`, `configSchemaVersion: 1`, and a `capabilities` array:

- Unified Worker & standalone Node.js 24: `["files-v1", "presence-v1", "signal-v1", "desktop-v1"]`
- Pages Functions (HTTP only): `["files-v1"]`

### Real-time Presence & Signaling (`GET /v1/presence`)

Upgrade to WebSocket with the same device headers (`Authorization: Bearer <deviceToken>` and `X-Hinge-Relay-Device: <relayDeviceId>`). All presence/signal payloads are end-to-end encrypted by clients; the server stores and forwards opaque strings only.

Client -> Server JSON frames (max 16 KiB):

- `"ping"` (or `{"type":"ping"}`) -> server replies `"pong"` (handled at Cloudflare edge without waking the Durable Object).
- `{"type":"presence","seq":1,"payload":"<opaque-e2ee-<=4096>"}` -> updates state monotonically by `seq` and broadcasts `peer_update` to subscribers.
- `{"type":"subscribe","peers":["<relayDeviceId>",...]}` (max 32) -> registers live subscriptions and returns `snapshot`.
- `{"type":"query","peers":["<relayDeviceId>",...]}` -> one-shot `snapshot`.
- `{"type":"signal","to":"<relayDeviceId>","signalId":"<id>","payload":"<opaque-e2ee-<=8192>"}` -> forwards live to peer if connected and replies `{"type":"signal_ack","signalId":"...","delivered":true|false}`.

Server -> Client frames:

- `{"type":"snapshot","serverTime":<ms>,"peers":{"<id>":{"online":true,"lastSeen":<ms>,"seq":1,"payload":"..."}}}`
- `{"type":"peer_update","relayDeviceId":"<id>","online":true|false,"lastSeen":<ms>,"seq":1,"payload":"..."}`
- `{"type":"signal","from":"<id>","signalId":"<id>","payload":"...","ts":<ms>}`
- `{"type":"signal_ack","signalId":"<id>","delivered":true|false}`

HTTP fallback: `GET /v1/presence?peers=id1,id2` (authenticated) returns `{"serverTime":<ms>,"peers":{...}}`.

### Unified Desktop Tunnel

- Unified mode (reuses device token auth): `GET /v1/desktop/host` and `GET /v1/desktop/phone?target=<hostRelayDeviceId>` (WebSocket upgrade). Both peers receive `"ready"` when paired; binary frames (<= 64 KiB) and phone flow-control `"ack:<bytes>"` frames are forwarded blindly.
- Legacy compatibility: `GET /v1/host` and `GET /v1/phone` remain available when `HOST_KEY` and `PHONE_KEY` (64 lowercase hex chars each) are configured.

### Single-Use Device Invite Authorization (`invite-v1`)

Any already-registered device can authorize another device without sharing or keeping `RELAY_ADMIN_TOKEN`:

- `POST /v1/invites` (authenticated with `Authorization: Bearer <deviceToken>` + `X-Hinge-Relay-Device`): optional JSON `{"ttlSeconds": 600}` (clamped to `60..1800`). Returns `{"inviteCode": "<32-byte-base64url>", "expiresAt": <unixSeconds>}`. The server stores only the SHA-256 hash.
- `POST /v1/register/invite` (`Authorization: Bearer <inviteCode>`): registers the new device with `{"relayDeviceId", "name", "platform", "clientVersion"}`, atomically marks the invite consumed via `inviteused/{hash}.json` (`onlyIf` / `ON CONFLICT DO NOTHING`), deletes `invites/{hash}.json`, and returns `{"relayDeviceId", "deviceToken", "apiVersion": 1}`.

### Built-in Lightweight Web UI & Admin APIs (`admin-ui-v1`)

- `GET /`: serves a zero-dependency status & admin HTML page with strict CSP (`default-src 'none'`). Unauthenticated visitors see public health/capabilities only.
- All admin endpoints require `Authorization: Bearer <RELAY_ADMIN_TOKEN>` (kept strictly in browser memory, never in URLs/cookies/storage):
  - `GET /v1/admin/devices` — list registered devices (without `tokenHash`) and best-effort online status.
  - `DELETE /v1/admin/devices/:relayDeviceId` — immediately revoke a device token.
  - `POST /v1/admin/invites` — generate a single-use invite code (`60..1800s`).
  - `POST /v1/admin/cleanup` — run one throttled expired-object cleanup pass.

## Relay 2.0.0 compatibility

The Worker, Pages function and standalone server use the same API v1 payloads. Health adds `serverTime` (Unix seconds) and `maxTtlHours`. Choose an expiry at or before the server deadline. For a resume, reuse the original expiry and identity. Health is independent of storage and registration.

Creating or resuming an upload returns `transferId`, `uploadId`, `partSize`, `partCount`, `createdAt`, `expiresAt` and an ordered `uploadedParts` array of `{partNumber, etag}`. Numbers start at 1. Older servers may omit the extra fields. Preserve the original encrypted manifest and part list before attempting completion. Retry an uncertain completion with the same request. A missing legacy task after a lost response is ambiguous. Verify delivery before starting a new task.

Inbox and receipt queries accept a URL-encoded `cursor`. Continue while the returned cursor is non-null even on an empty filtered page. Commit a local receive record before acknowledging. Once inbox cleanup has finished, replaying ACK will not recreate a consumed receipt.

`POST /v1/maintenance/cleanup` runs one bounded batch. On Pages use a separate bearer secret of at least 32 characters in `RELAY_CLEANUP_TOKEN`. Disabled by default. A repeated request within the same UTC minute returns 429. Workers use a scheduled event and the standalone process has its own timer. See [Hosting](HOSTING.md).

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/v1/health` | health and schema versions |
| POST | `/v1/register` | register/rotate one device token |
| GET | `/v1/devices/:relayDeviceId` | check that a trusted peer is registered |
| POST | `/v1/transfers` | create or resume an R2 multipart upload |
| PUT | `/v1/transfers/:transferId/parts/:partNumber?uploadId=...` | upload one encrypted part |
| POST | `/v1/transfers/:transferId/complete` | commit all parts and publish the inbox manifest |
| GET | `/v1/inbox` | list complete manifests for the authenticated receiver |
| GET | `/v1/transfers/:transferId/parts/:partNumber` | download one encrypted part |
| POST | `/v1/transfers/:transferId/ack` | delete the blob after local verification |
| GET | `/v1/receipts` | list sender delivery receipts |
| DELETE | `/v1/receipts/:transferId` | remove one consumed receipt |

The fixed plaintext part size is 8 MiB. Each encrypted part is the plaintext plus a 16-byte AES-GCM tag. Object keys are derived from opaque IDs; original file names never become object keys.

The outer inbox manifest contains only routing, expiry, part geometry, ciphertext size, and encrypted metadata. Hinge decrypts the metadata and verifies the final plaintext SHA-256 before acknowledging.


## Reliability update (Relay 1.0.2, API v1 unchanged)

- Uploads are limited to 10,000 parts of 8 MiB plaintext (maximum 78.125 GiB per file). Windows/Android 2.5.2 reject oversized files before hashing/upload. Non-final parts must declare the full encrypted block size; completion checks the actual R2 object size against the manifest before publishing.
- Repeating complete with the same authenticated sender and identical manifest returns the stored/delivered result. A changed manifest is rejected. New multipart objects carry sender/transfer metadata so an interrupted completion can resume after R2 completion without completing the consumed upload ID again.
- ACK stores an acknowledgement marker before destructive cleanup. Retrying as the same receiver finishes partial cleanup and returns delivered; an unknown or other receiver's transfer still returns 404. Markers retain the encrypted manifest and routing/receipt metadata, never file bytes or plaintext names, for the configured TTL after delivery (default seven days). In 2.0.0 a fully processed ACK can be retried after receipt consumption.
- Expired transfers are excluded from inbox and rejected for download/new completion/first ACK with 410. Cleanup paginates inbox, unfinished transfers, receipts and acknowledgement markers. Receipts and markers expire after the configured TTL following delivery.
- Deploying this patch requires no new bindings or secrets. Health reports the actual code version; an older RELAY_VERSION variable in a user-owned wrangler.jsonc does not override it.
- An upload initiated before this patch can still complete normally. If that old upload already completed in R2 but failed before publishing its manifest, missing ownership metadata prevents safe recovery: retry as a new file task. Already published old inbox records remain readable until expiry.
- Concurrent writes to one upload are still unsupported; clients continue sequential upload. Hinge Android 3.12.0 and Windows 3.5.0 implement bounded transient retries and persistent checkpoints. Cancellation after publication and real-time desktop streaming are outside this API.
