/*
 * Copyright The OpenTelemetry Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { dataContentId } from "./data-content-id.ts";

const releases =
  "https://github.com/open-telemetry/opentelemetry-ecosystem-explorer/releases/download";
const sha256 = /^[0-9a-f]{64}$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readPins(publicDir: string) {
  const manifest: unknown = JSON.parse(
    fs.readFileSync(path.join(publicDir, "data-manifest.json"), "utf8")
  );
  if (
    !isObject(manifest) ||
    !isObject(manifest.ecosystems) ||
    !Object.keys(manifest.ecosystems).length
  ) {
    throw new Error("data-manifest.json must contain a nonempty ecosystems object");
  }
  return Object.entries(manifest.ecosystems).map(([name, block]) => {
    if (!/^[a-z][a-z0-9-]*$/.test(name) || !isObject(block)) {
      throw new Error(`Invalid ecosystem in data-manifest.json: ${JSON.stringify(name)}`);
    }
    const { asset, release_tag, archive_sha256, content_digest } = block;
    if (
      typeof content_digest !== "string" ||
      !sha256.test(content_digest) ||
      typeof archive_sha256 !== "string" ||
      !sha256.test(archive_sha256)
    ) {
      throw new Error(`${name}: invalid content_digest or archive_sha256`);
    }
    if (
      asset !== `${name}.tar.gz` ||
      release_tag !== `data-${name}-${content_digest.slice(0, 12)}`
    ) {
      throw new Error(`${name}: invalid asset or release_tag`);
    }
    return { name, url: `${releases}/${release_tag}/${asset}`, archive_sha256, content_digest };
  });
}

type Pin = ReturnType<typeof readPins>[number];
type Download = (url: string) => Promise<Response>;

function cached(directory: string, digest: string): boolean {
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return false;
  try {
    return dataContentId(directory, { regularFilesOnly: true }) === digest;
  } catch {
    // A tree with unreadable or unsupported entries can still be replaced with the pinned copy.
    return false;
  }
}

async function stageTree(pin: Pin, stage: string, download: Download): Promise<void> {
  const response = await download(pin.url);
  if (!response.ok || !response.body) throw new Error(`${pin.url}: HTTP ${response.status}`);

  const archive = path.join(stage, "download.tar.gz");
  const hash = createHash("sha256");
  await pipeline(
    response.body,
    new Transform({
      transform(chunk, _encoding, callback) {
        hash.update(chunk);
        callback(null, chunk);
      },
    }),
    fs.createWriteStream(archive)
  );
  const compressed = hash.digest("hex");
  if (compressed !== pin.archive_sha256) {
    throw new Error(
      `${pin.name}: archive_sha256 expected ${pin.archive_sha256}, got ${compressed}`
    );
  }

  const tree = path.join(stage, "new", pin.name);
  fs.mkdirSync(tree);
  execFileSync("python3", [path.join(import.meta.dirname, "extract-database.py"), archive, tree], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (!fs.lstatSync(tree, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`${pin.name}: missing staged directory`);
  }
  const content = dataContentId(tree, { regularFilesOnly: true });
  if (content !== pin.content_digest) {
    throw new Error(`${pin.name}: content_digest expected ${pin.content_digest}, got ${content}`);
  }
}

/** Install the manifest's pinned trees only after every cache miss has been verified. */
export async function fetchDatabase(publicDir: string, download: Download = fetch): Promise<void> {
  if (process.env.SKIP_FETCH_DATABASE === "1") {
    console.log("Using the producer's candidate database");
    return;
  }
  const pins = readPins(publicDir);
  const data = path.join(publicDir, "data");
  // An exclusive directory keeps concurrent writers from moving each other's backups.
  const stage = path.join(publicDir, ".fetch-database");
  if (fs.lstatSync(stage, { throwIfNoEntry: false })) {
    throw new Error(
      `A database fetch is running or was interrupted. Once it has stopped, restore any ` +
        `backups from ${path.join(stage, "previous")} to ${data}, remove ${stage}, and retry.`
    );
  }
  const current = fs.lstatSync(data, { throwIfNoEntry: false });
  if (current && !current.isDirectory()) throw new Error(`${data} must be a directory`);
  const pending = pins.filter((pin) => !cached(path.join(data, pin.name), pin.content_digest));
  if (!pending.length) return;

  fs.mkdirSync(stage, { mode: 0o700 });
  const undo: Array<() => void> = [];
  const rollbackErrors: unknown[] = [];
  try {
    fs.mkdirSync(path.join(stage, "new"));
    fs.mkdirSync(path.join(stage, "previous"));
    for (const pin of pending) await stageTree(pin, stage, download);

    if (!current) {
      fs.mkdirSync(data);
      undo.push(() => fs.rmdirSync(data));
    }
    for (const { name } of pending) {
      const target = path.join(data, name);
      const tree = path.join(stage, "new", name);
      const backup = path.join(stage, "previous", name);
      if (fs.lstatSync(target, { throwIfNoEntry: false })) {
        fs.renameSync(target, backup);
        undo.push(() => fs.renameSync(backup, target));
      }
      fs.renameSync(tree, target);
      undo.push(() => fs.renameSync(target, tree));
    }
  } catch (error) {
    for (const restore of undo.reverse()) {
      try {
        restore();
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length) {
      throw new AggregateError(
        rollbackErrors,
        `Database rollback failed. Backups are in ${stage}`,
        { cause: error }
      );
    }
    throw error;
  } finally {
    if (!rollbackErrors.length) fs.rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  // Let an interrupted transfer unwind and remove its staging directory before exiting.
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    await fetchDatabase(path.resolve(import.meta.dirname, "../public"), (url) =>
      fetch(url, { signal: controller.signal })
    );
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
}
