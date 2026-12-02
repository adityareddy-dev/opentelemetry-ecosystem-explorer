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
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs, {
  lstatSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { fetchDatabase } from "./fetch-database";

type Tree = Record<string, string>;
type Member = { name: string; body?: string; type?: string; link?: string };

// The publisher uses Python's GNU tar format, including its extended headers for long names.
function pack(members: Member[]): Buffer {
  return execFileSync(
    "python3",
    [
      "-c",
      `
import io, json, sys, tarfile
with tarfile.open(fileobj=sys.stdout.buffer, mode="w|gz", format=tarfile.GNU_FORMAT) as archive:
    for member in json.load(sys.stdin):
        info = tarfile.TarInfo(member["name"])
        info.type = member.get("type", "0").encode("ascii")
        info.linkname = member.get("link", "")
        body = member.get("body", "").encode("utf-8")
        info.size = len(body)
        archive.addfile(info, io.BytesIO(body))
`,
    ],
    { input: JSON.stringify(members) }
  );
}

function files(tree: Tree): Member[] {
  return Object.entries(tree).map(([name, body]) => ({ name, body }));
}

function sha256(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const repo = "https://github.com/open-telemetry/opentelemetry-ecosystem-explorer";
const assets = new Map<string, Buffer>();
const requests: string[] = [];
const server = createServer((request, response) => {
  const asset = assets.get(request.url ?? "");
  if (!asset) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "Content-Type": "application/gzip" }).end(asset);
});
let origin: string;
let projectDir: string;
let publicDir: string;

beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
});

beforeEach(() => {
  projectDir = mkdtempSync(path.join(tmpdir(), "fetch-database-"));
  publicDir = path.join(projectDir, "public");
  mkdirSync(publicDir);
  assets.clear();
  requests.length = 0;
});

afterEach(() => rmSync(projectDir, { recursive: true, force: true }));

function releaseUrl(entry: { release_tag: string; asset: string }): string {
  return `${repo}/releases/download/${entry.release_tag}/${entry.asset}`;
}

function release(ecosystem: string, tree: Tree, bytes = pack(files(tree))) {
  const lines = Object.keys(tree)
    .sort()
    .map((name) => `${sha256(tree[name])}  ${name}\n`);
  const digest = sha256(lines.join(""));
  const entry = {
    release_tag: `data-${ecosystem}-${digest.slice(0, 12)}`,
    asset: `${ecosystem}.tar.gz`,
    content_digest: digest,
    archive_sha256: sha256(bytes),
    registry_commit: "a".repeat(40),
  };
  assets.set(new URL(releaseUrl(entry)).pathname, bytes);
  return entry;
}

function manifest(ecosystems: Record<string, ReturnType<typeof release>>): void {
  writeFileSync(path.join(publicDir, "data-manifest.json"), JSON.stringify({ ecosystems }));
}

function download(url: string): Promise<Response> {
  requests.push(url);
  return fetch(new URL(new URL(url).pathname, origin));
}

function writeData(name: string, body: string): void {
  const target = path.join(publicDir, "data", name);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, body);
}

function readData(name: string): string {
  return readFileSync(path.join(publicDir, "data", name), "utf8");
}

describe("fetchDatabase", () => {
  it("downloads stale and missing trees, leaves a matching tree offline, and preserves curated data", async () => {
    const longName = `versions/${"feature-".repeat(14)}index.json`;
    const collector = release("collector", { [longName]: "current\n" });
    const python = release("python", { "index.json": "python\n" });
    const js = release("javascript", { "index.json": "javascript\n" });
    manifest({ collector, python, javascript: js });
    writeData("collector/obsolete.json", "old\n");
    writeData("python/index.json", "python\n");
    writeData("defaults/settings.json", "curated\n");
    writeData("activity/index.json", "curated activity");

    await fetchDatabase(publicDir, download);
    expect(requests.toSorted()).toEqual([releaseUrl(collector), releaseUrl(js)].sort());
    expect(readData(`collector/${longName}`)).toBe("current\n");
    expect(readdirSync(path.join(publicDir, "data/collector"))).toEqual(["versions"]);
    expect(readData("javascript/index.json")).toBe("javascript\n");
    expect(readData("python/index.json")).toBe("python\n");
    expect(readData("defaults/settings.json")).toBe("curated\n");
    expect(readData("activity/index.json")).toBe("curated activity");

    requests.length = 0;
    await fetchDatabase(publicDir, download);
    expect(requests).toEqual([]);
  });

  it("downloads an empty tree when its destination directory is missing", async () => {
    const collector = release("collector", {});
    manifest({ collector });
    await fetchDatabase(publicDir, download);
    expect(requests).toEqual([releaseUrl(collector)]);
    expect(readdirSync(path.join(publicDir, "data/collector"))).toEqual([]);
  });

  it("can retry a CLI download interrupted by Ctrl-C", async () => {
    manifest({ collector: release("collector", { "index.json": "pinned" }) });
    writeData("collector/index.json", "previous");
    const scripts = path.join(projectDir, "scripts");
    mkdirSync(scripts);
    for (const name of ["fetch-database.ts", "data-content-id.ts", "generated-data.ts"]) {
      fs.copyFileSync(path.join(import.meta.dirname, name), path.join(scripts, name));
    }
    const preload = path.join(projectDir, "interrupt.mjs");
    writeFileSync(
      preload,
      `
      globalThis.fetch = (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("interrupted download")));
        setImmediate(() => process.kill(process.pid, "SIGINT"));
      });
    `
    );
    const run = spawnSync("bun", ["--preload", preload, path.join(scripts, "fetch-database.ts")], {
      encoding: "utf8",
      timeout: 5000,
    });
    expect(run.stderr).toContain("interrupted download");
    expect(run.status).toBe(1);
    expect(readData("collector/index.json")).toBe("previous");
    await fetchDatabase(publicDir, download);
    expect(readData("collector/index.json")).toBe("pinned");
  });

  it("keeps the producer's candidate even when it differs from the release", async () => {
    manifest({ collector: release("collector", { "index.json": "pinned" }) });
    writeData("collector/index.json", "candidate");
    vi.stubEnv("SKIP_FETCH_DATABASE", "1");
    try {
      await fetchDatabase(publicDir, download);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(requests).toEqual([]);
    expect(readData("collector/index.json")).toBe("candidate");
  });

  it("accepts explicit directories and ./ prefixes", async () => {
    const tree = { "nested/index.json": "pinned" };
    const entries = [
      { name: ".", type: "5" },
      { name: "./nested/index.json", body: "pinned" },
      { name: "nested", type: "5" },
    ];
    manifest({ collector: release("collector", tree, pack(entries)) });
    await fetchDatabase(publicDir, download);
    expect(readData("collector/nested/index.json")).toBe("pinned");
  });

  it("replaces a matching cache containing an unverified symlink", async () => {
    const tree = { "index.json": "pinned" };
    manifest({ collector: release("collector", tree) });
    writeData("collector/index.json", "pinned");
    writeData("defaults/settings.json", "curated");
    symlinkSync("../defaults/settings.json", path.join(publicDir, "data/collector/link.json"));

    await fetchDatabase(publicDir, download);
    expect(requests).toHaveLength(1);
    expect(readdirSync(path.join(publicDir, "data/collector"))).toEqual(["index.json"]);
    expect(readData("defaults/settings.json")).toBe("curated");
  });

  it("reports archive_sha256 before attempting to open a corrupted gzip stream", async () => {
    const collector = release("collector", { "index.json": "updated\n" });
    manifest({ collector });
    assets.set(new URL(releaseUrl(collector)).pathname, Buffer.from("truncated download"));
    writeData("collector/index.json", "previous\n");
    await expect(fetchDatabase(publicDir, download)).rejects.toThrow(/archive_sha256/);
    expect(readData("collector/index.json")).toBe("previous\n");
  });

  it("preserves both trees when the second download passes archive_sha256 but fails content_digest", async () => {
    const collector = release("collector", { "index.json": "new collector" });
    const python = release(
      "python",
      { "index.json": "new python" },
      pack([{ name: "index.json", body: "different" }])
    );
    manifest({ collector, python });
    writeData("collector/index.json", "old collector");
    writeData("python/index.json", "old python");

    await expect(
      fetchDatabase(publicDir, (url) => {
        expect(readdirSync(path.join(publicDir, "data")).sort()).toEqual(["collector", "python"]);
        expect(readData("collector/index.json")).toBe("old collector");
        return download(url);
      })
    ).rejects.toThrow(/content_digest/);
    expect(requests.toSorted()).toEqual([releaseUrl(collector), releaseUrl(python)].sort());
    expect(readData("collector/index.json")).toBe("old collector");
    expect(readData("python/index.json")).toBe("old python");
    expect(readdirSync(path.join(publicDir, "data")).sort()).toEqual(["collector", "python"]);
  });

  it("rolls back completed swaps if the last install rename fails", async () => {
    const tree = { "index.json": "new" };
    manifest({
      collector: release("collector", tree),
      python: release("python", tree),
      javascript: release("javascript", tree),
    });
    writeData("collector/index.json", "previous collector");
    writeData("javascript/index.json", "previous javascript");

    const rename = fs.renameSync;
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(from).endsWith("/new/javascript")) throw new Error("simulated rename failure");
      rename(from, to);
    });
    try {
      await expect(fetchDatabase(publicDir, download)).rejects.toThrow("simulated rename failure");
    } finally {
      fault.mockRestore();
    }
    expect(readData("collector/index.json")).toBe("previous collector");
    expect(readData("javascript/index.json")).toBe("previous javascript");
    expect(readdirSync(path.join(publicDir, "data")).sort()).toEqual(["collector", "javascript"]);
    expect(readdirSync(publicDir).sort()).toEqual(["data", "data-manifest.json"].sort());
  });

  it("rejects a manifest key that is not an ecosystem name", async () => {
    manifest({ "../outside": release("../outside", {}) });
    await expect(fetchDatabase(publicDir, download)).rejects.toThrow(/ecosystem/);
    expect(requests).toEqual([]);
  });

  it.each([
    ["release tag with a different digest prefix", { release_tag: "data-python-000000000000" }],
    ["asset for another ecosystem", { asset: "collector.tar.gz" }],
    ["malformed archive digest", { archive_sha256: "unknown" }],
    ["malformed content digest", { content_digest: "0".repeat(63) }],
  ] as const)("rejects a manifest with a %s before making any requests", async (_label, fields) => {
    const collector = release("collector", {});
    const python = release("python", {});
    manifest({ collector, python: { ...python, ...fields } });
    await expect(fetchDatabase(publicDir, download)).rejects.toThrow();
    expect(requests).toEqual([]);
  });

  it("rejects absolute member paths", async () => {
    const outside = path.join(publicDir, "outside.json");
    manifest({ collector: release("collector", {}, pack([{ name: outside }])) });
    await expect(fetchDatabase(publicDir, download)).rejects.toThrow(/invalid archive path/);
    expect(lstatSync(outside, { throwIfNoEntry: false })).toBeUndefined();
  });

  const memberCases: [string, Member[]][] = [
    ["parent path component", [{ name: "../extra.json" }]],
    ["case-insensitive filename collision", [{ name: "INDEX.json" }]],
    ["symbolic link", [{ name: "alias.json", type: "2", link: "index.json" }]],
    ["hard link", [{ name: "alias.json", type: "1", link: "index.json" }]],
    ["repeated file", [{ name: "index.json", body: "release" }]],
    ["repeated file under a ./ alias", [{ name: "./index.json" }]],
    ["file used as a directory", [{ name: "index.json/child" }]],
    ["FIFO", [{ name: "pipe", type: "6" }]],
  ];

  it.each(memberCases)("rejects a %s without installing the archive", async (_label, extra) => {
    const tree = { "index.json": "release" };
    const collector = release("collector", tree, pack([...files(tree), ...extra]));
    manifest({ collector });
    writeData("collector/index.json", "previous");
    await expect(fetchDatabase(publicDir, download)).rejects.toThrow(/database extraction failed/);
    expect(readData("collector/index.json")).toBe("previous");
    expect(readdirSync(path.join(publicDir, "data/collector"))).toEqual(["index.json"]);
  });
});
