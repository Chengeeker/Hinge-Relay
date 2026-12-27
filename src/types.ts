// The HTTP layer only needs this subset of an object store. R2Bucket satisfies
// it structurally. Other backends can expose the same range and multipart API.
export interface RelayObject {
  size: number;
  customMetadata?: Record<string, string>;
}

export interface RelayBody extends RelayObject {
  body: ReadableStream<Uint8Array>;
  json<T>(): Promise<T>;
}

export interface RelayMultipart {
  uploadId: string;
  uploadPart(partNumber: number, body: ReadableStream<Uint8Array>): Promise<UploadedPart>;
  complete(parts: UploadedPart[]): Promise<RelayObject>;
  abort(): Promise<unknown>;
}

export interface RelayBucket {
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<RelayBody | null>;
  head(key: string): Promise<RelayObject | null>;
  // If onlyIf.etagDoesNotMatch is "*", atomically insert or return null on conflict.
  put(key: string, value: string, options?: {
    httpMetadata?: { contentType?: string };
    onlyIf?: { etagDoesNotMatch: string };
  }): Promise<unknown>;
  delete(key: string): Promise<unknown>;
  list(options: { prefix: string; limit: number; cursor?: string }): Promise<{
    objects: { key: string; uploaded: Date }[];
    truncated: boolean;
    cursor?: string;
  }>;
  createMultipartUpload(key: string, options: {
    httpMetadata: { contentType: string };
    customMetadata: Record<string, string>;
  }): Promise<RelayMultipart>;
  resumeMultipartUpload(key: string, uploadId: string): RelayMultipart;
}

export interface HubNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(input: Request | string, init?: RequestInit): Promise<Response> };
}

export interface Env {
  BUCKET: RelayBucket;
  HUB?: HubNamespace;
  HOST_KEY?: string;
  PHONE_KEY?: string;
  RELAY_ADMIN_TOKEN?: string;
  RELAY_CLEANUP_TOKEN?: string;
  RELAY_VERSION?: string;
  RELAY_CAPABILITIES?: string;
  DEFAULT_TTL_HOURS?: string;
}

export interface PresenceRecord {
  relayDeviceId: string;
  lastSeen: number;
  seq: number;
  payload: string | null;
}

export interface PresenceSnapshotItem {
  online: boolean;
  lastSeen: number | null;
  seq: number | null;
  payload: string | null;
}

export interface DeviceRecord {
  version: 1;
  relayDeviceId: string;
  tokenHash: string;
  name: string;
  platform: string;
  clientVersion: string;
  registeredAt: number;
  lastSeen: number;
}

export interface TransferRecord {
  version: 1;
  transferId: string;
  senderRelayDeviceId: string;
  receiverRelayDeviceId: string;
  objectKey: string;
  uploadId: string;
  partSize: number;
  partCount: number;
  expiresAt: number;
  createdAt: number;
  parts: Record<string, string>;
  // Absent on v1 uploads, where all ETags are stored in parts.
  partShards?: number;
}

export interface RelayManifest {
  version: 1;
  transferId: string;
  senderRelayDeviceId: string;
  receiverRelayDeviceId: string;
  createdAt: number;
  expiresAt: number;
  partSize: number;
  partCount: number;
  ciphertextSize: number;
  encryption: "AES-256-GCM";
  metadataCiphertext: string;
  metadataNonce: string;
  metadataTag: string;
}

export interface Receipt {
  version: 1;
  transferId: string;
  senderRelayDeviceId: string;
  receiverRelayDeviceId: string;
  status: "delivered";
  deliveredAt: number;
}

export interface UploadedPart {
  partNumber: number;
  etag: string;
}

export interface Acknowledgement {
  manifest: RelayManifest;
  receipt: Receipt;
}
