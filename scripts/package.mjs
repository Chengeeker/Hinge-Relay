import { copyFile, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";

const version = (await readFile("VERSION", "utf8")).trim();
for (const filename of ["package.json", "package-lock.json"]) {
  if (JSON.parse(await readFile(filename, "utf8")).version !== version) throw Error("Version mismatch");
}
for (const name of ["pages/404.html","pages/_routes.json","node/compose.yaml","node/Dockerfile","node/.dockerignore"]) {
  await copyFile("deploy/" + name, "dist/" + name);
}
for (const [platform, bundle] of [["node","relay.mjs"],["pages","_worker.js"]]) {
  const root = "dist/" + platform + "/";
  const contents = await readFile(root + bundle);
  if (!contents.includes(version)) throw Error("Wrong version in " + bundle);
  const hash = createHash("sha256").update(contents).digest("hex");
  await writeFile(root + "SHA256SUMS", hash + "  " + bundle + "\n");
  await copyFile("LICENSE", root + "LICENSE");
  for (const dependency of platform === "node" ? ["hono","@hono/node-server"] : ["hono"]) {
    await copyFile("node_modules/" + dependency + "/LICENSE", root + (dependency === "hono" ? "LICENSE-hono" : "LICENSE-hono-node"));
  }
}
