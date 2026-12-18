// Black-box tests run on the packaged applications. No Cloudflare credentials.
import assert from "node:assert/strict";
import { randomBytes, randomUUID, createCipheriv, createDecipheriv } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";

const secret = () => randomBytes(32).toString("hex");
const admin = secret(), cleanup = secret();
const root = await mkdtemp(join(tmpdir(), "hinge-ci-"));
const origin = "http://127.0.0.1:18967";
const env = { ...process.env, HOST:"127.0.0.1", PORT:"18967", RELAY_ADMIN_TOKEN:admin, RELAY_DATA_DIR:root,
  DEFAULT_TTL_HOURS:"24", WRANGLER_SEND_METRICS:"false", CI:"true" };
let child;
async function start(mode) {
  const args = mode === "node" ? [resolve("dist/node/relay.mjs")] : [
    resolve("node_modules/wrangler/wrangler-dist/cli.js"), "pages", "dev", resolve("dist/pages"),
    "--ip", "127.0.0.1", "--port", env.PORT, "--r2", "BUCKET", "--compatibility-date", "2026-09-22",
    "--binding", "RELAY_ADMIN_TOKEN=" + admin, "--binding","RELAY_CLEANUP_TOKEN=" + cleanup,
    "--binding","DEFAULT_TTL_HOURS=24"
  ];
  child = spawn(process.execPath, args, { env, cwd:root, stdio:["ignore","pipe","pipe"] });
  for (const stream of [child.stdout,child.stderr]) {
    stream.on("data", chunk => process.stdout.write(chunk.toString().replaceAll(admin,"***").replaceAll(cleanup,"***")));
  }
  for (let i=0; i<120 && child.exitCode === null; i++) {
    await delay(250);
    try {
      if ((await fetch(origin + "/v1/health", {signal:AbortSignal.timeout(2000)})).ok) return;
    } catch { /* listening socket is not ready */ }
  }
  throw Error(mode + " did not start");
}
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const done = once(child,"exit");
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 6000);
  try { await done; } finally { clearTimeout(timer); }
}
async function api(method, path, headers={}, data, code=200) {
  const binary = Buffer.isBuffer(data);
  const res = await fetch(origin + "/v1/" + path, { method,
    headers: { "Content-Type":binary ? "application/octet-stream":"application/json", ...headers },
    body:binary ? data : JSON.stringify(data), signal:AbortSignal.timeout(20000) });
  if (res.status !== code) throw Error(method + " " + path.split("?")[0] + ": " + res.status + " " + (await res.text()).slice(0,160));
  if (code !== 200) return;
  return res.headers.get("content-type").includes("octet-stream") ? Buffer.from(await res.arrayBuffer()) : res.json();
}
const bearer = token => ({Authorization:"Bearer " + token});
async function register(relayDeviceId) {
  const {deviceToken} = await api("POST","register",bearer(admin),{relayDeviceId});
  return {...bearer(deviceToken),"X-Hinge-Relay-Device":relayDeviceId};
}
async function roundTrip(mode) {
  await start(mode);
  const health = await api("GET","health");
  assert.equal(health.service,"hinge-relay");
  assert.equal(health.apiVersion,1);
  assert.equal(health.maxTtlHours,24);
  const a = "sender-10000", b = "receiver-20000";
  const sender = await register(a), receiver = await register(b);
  await api("GET","inbox",{},undefined,401);
  const id = randomUUID(), base = "transfers/" + id;
  const partSize = 8*1024*1024;
  const request = {transferId:id,partSize,partCount:2,receiverRelayDeviceId:b,expiresAt:health.serverTime+3600};
  const {uploadId} = await api("POST","transfers",sender,request);
  const fileKey = randomBytes(32);
  const parts = [];
  const buffers = [randomBytes(partSize),randomBytes(27)];
  const nonces = [];
  for (const [index, data] of buffers.entries()) {
    const iv = randomBytes(12);
    nonces.push(iv);
    const cipher = createCipheriv("aes-256-gcm",fileKey,iv);
    const encrypted = Buffer.concat([cipher.update(data),cipher.final(),cipher.getAuthTag()]);
    const part = await api("PUT",base+"/parts/"+(index+1)+"?uploadId="+encodeURIComponent(uploadId),sender,encrypted);
    parts.push({partNumber:part.partNumber,etag:part.etag});
    if (!index) {
      if (mode === "node") { await stop(); await start(mode); }
      const resumed = await api("POST","transfers",sender,request);
      assert.equal(resumed.uploadId,uploadId);
      assert.deepEqual(resumed.uploadedParts,parts);
      assert.deepEqual((await api("GET","inbox",receiver)).items,[]);
    }
  }
  const manifest = { ...request, version:1,senderRelayDeviceId:a,createdAt:health.serverTime,
    ciphertextSize:partSize+27+32,encryption:"AES-256-GCM",metadataNonce:randomBytes(12).toString("base64url"),
    metadataTag:randomBytes(16).toString("base64url"),metadataCiphertext:"YWJj" };
  for (let n=0;n<2;n++) await api("POST",base+"/complete",sender,{parts,manifest,uploadId});
  if (mode === "node") { await stop(); await start(mode); }
  assert.deepEqual((await api("GET","inbox",receiver)).items,[manifest]);
  await api("GET",base+"/parts/1",sender,undefined,404);
  for (const [i, plain] of buffers.entries()) {
    const part = await api("GET",base+"/parts/"+(i+1),receiver);
    const decipher = createDecipheriv("aes-256-gcm",fileKey,nonces[i]);
    decipher.setAuthTag(part.subarray(-16));
    const result = Buffer.concat([decipher.update(part.subarray(0,-16)),decipher.final()]);
    assert.ok(result.equals(plain),"restored file mismatch");
  }
  for (let n=0;n<2;n++) await api("POST",base+"/ack",receiver,{});
  assert.equal((await api("GET","receipts",sender)).items[0].transferId,id);
  assert.deepEqual((await api("GET","inbox",receiver)).items,[]);
  await api("GET",base+"/parts/1",receiver,undefined,404);
  await api("DELETE","receipts/"+id,sender,undefined,204);
  assert.deepEqual((await api("GET","receipts",sender)).items,[]);
  if (mode==="pages") {
    await api("POST","maintenance/cleanup",bearer(admin),{},401);
    await api("POST","maintenance/cleanup",bearer(cleanup),{});
  } else {
    await api("POST","maintenance/cleanup",bearer(cleanup),{},404);
  }
  await stop();
  if (mode==="node") {
    const db = new DatabaseSync(join(root,"relay.sqlite"),{readOnly:true});
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM parts").get().n,0);
    db.close();
  }
  console.log(mode + " passed: registration, multipart resume, decrypt, duplicate complete/ack, receipt and cleanup");
}
try {
  await roundTrip("node");
  await roundTrip("pages");
} finally {
  await stop();
  await rm(root,{recursive:true,force:true});
}
