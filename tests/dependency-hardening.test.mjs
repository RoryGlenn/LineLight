import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { RawImage, Tensor, matmul } from "@huggingface/transformers";
import { createElement } from "react";
import sharp from "sharp";
import { ImageResponse } from "vinext/shims/og";

const execFileAsync = promisify(execFile);

async function listFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFiles(path)));
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files;
}

test("Transformers runs its built-in matrix operator with the Node runtime", async () => {
  const row = new Tensor("float32", [2, 3], [1, 2]);
  const column = new Tensor("float32", [4, 5], [2, 1]);

  const result = await matmul(row, column);
  assert.deepEqual(result.tolist(), [[23]]);
});

test("vinext can render a metadata image and read its dimensions", async () => {
  const fromVinext = createRequire(import.meta.resolve("vinext"));
  const { imageSize } = fromVinext("image-size");
  const response = new ImageResponse(
    createElement("div", {
      style: { backgroundColor: "teal", width: 48, height: 24 },
    }),
    { width: 48, height: 24 },
  );

  const png = new Uint8Array(await response.arrayBuffer());
  assert.deepEqual(imageSize(png), { type: "png", width: 48, height: 24 });
});

test("Transformers image helpers remain compatible with patched Sharp", async () => {
  assert.equal(sharp.versions.sharp, "0.35.6");

  const source = new RawImage(
    new Uint8ClampedArray([
      255, 0, 0,
      0, 255, 0,
      0, 0, 255,
      255, 255, 255,
    ]),
    2,
    2,
    3,
  );
  const affineResized = await source.resize(4, 4, {
    resample: "bilinear",
  });
  const lanczosResized = await source.resize(4, 4, {
    resample: "lanczos",
  });
  const padded = await lanczosResized.pad([1, 1, 1, 1]);
  const cropped = await padded.crop([1, 1, 4, 4]);
  const encoded = await cropped.toSharp().png().toBuffer();
  const decoded = await RawImage.read(
    new Blob([encoded], { type: "image/png" }),
  );

  assert.deepEqual(affineResized.size, [4, 4]);
  assert.deepEqual(lanczosResized.size, [4, 4]);
  assert.deepEqual(padded.size, [6, 6]);
  assert.deepEqual(cropped.size, [4, 4]);
  assert.deepEqual(decoded.size, [4, 4]);
  assert.equal(decoded.channels, 3);
  assert.equal(decoded.data.length, 4 * 4 * 3);
});

test("Drizzle Kit remains compatible with patched esbuild", async () => {
  const { stdout } = await execFileAsync(
    "./node_modules/.bin/drizzle-kit",
    ["check"],
  );

  assert.match(stdout, /Everything's fine/u);
});

test("production artifacts exclude native Sharp and libvips files", async () => {
  const files = await listFiles("dist");
  const nativeImageFiles = files.filter((path) =>
    /(?:^|[/\\])(?:@img|sharp|libvips)(?:[/\\]|$)|\.node$/iu.test(path),
  );
  const offlineWorkers = files.filter((path) =>
    /^offline-speech\.worker-.*\.js$/u.test(basename(path)),
  );

  assert.deepEqual(nativeImageFiles, []);
  assert.ok(offlineWorkers.length >= 1);

  for (const worker of offlineWorkers) {
    const source = await readFile(worker, "utf8");
    assert.doesNotMatch(source, /@img[/\\]sharp|sharp-libvips|sharp\.node/iu);
  }
});

test("production ships a working untransformed phonemizer runtime", async () => {
  const files = await listFiles("dist");
  const phonemizerRuntimes = files.filter((path) =>
    /^phonemizer-.*\.js$/u.test(basename(path)),
  );
  const runtimeBasenames = new Set(
    phonemizerRuntimes.map((path) => basename(path)),
  );
  const clientRuntime = phonemizerRuntimes.find((path) =>
    path.startsWith(join("dist", "client")),
  );

  assert.equal(runtimeBasenames.size, 1);
  assert.ok(clientRuntime);

  const [source, emitted] = await Promise.all([
    readFile("node_modules/phonemizer/dist/phonemizer.js"),
    readFile(clientRuntime),
  ]);
  assert.deepEqual(emitted, source);

  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "--experimental-vm-modules",
      "tests/helpers/phonemizer-worker-probe.mjs",
      resolve(clientRuntime),
    ],
    { timeout: 30_000 },
  );
  const probe = JSON.parse(stdout);

  assert.ok(probe.voiceCount > 0);
  assert.ok(probe.languageIdentifiers.includes("en-us"));
  assert.ok(probe.phonemes.some((entry) => entry.length > 0));

  const offlineWorkers = files.filter((path) =>
    /^offline-speech\.worker-.*\.js$/u.test(basename(path)),
  );
  assert.ok(offlineWorkers.length >= 1);
  for (const worker of offlineWorkers) {
    const workerSource = await readFile(worker, "utf8");
    assert.match(workerSource, /phonemizer-.*\.js/u);
    assert.doesNotMatch(workerSource, /Invalid language identifier/u);
  }
});

test("production ships the native-44.1 kHz voice ladder and local ORT runtime", async () => {
  const files = await listFiles("dist");
  const clientWasm = files.find(
    (path) =>
      path.startsWith(join("dist", "client")) &&
      /^ort-wasm-simd-threaded\.jsep-.*\.wasm$/u.test(basename(path)),
  );
  const clientWorker = files.find(
    (path) =>
      path.startsWith(join("dist", "client")) &&
      /^offline-speech\.worker-.*\.js$/u.test(basename(path)),
  );

  assert.ok(clientWasm);
  assert.ok(clientWorker);

  const [wasmBytes, workerSource] = await Promise.all([
    readFile(clientWasm),
    readFile(clientWorker, "utf8"),
  ]);
  assert.equal(
    createHash("sha256").update(wasmBytes).digest("hex"),
    "1e5a323ca41d859f324694c7b5ba2052bf8c1a96ff9721bc62e94f874d379fe1",
  );
  assert.match(workerSource, /Downloading the included neural voice model/u);
  assert.match(workerSource, new RegExp(basename(clientWasm)));
  assert.match(workerSource, /vector_estimator\.onnx/u);
  assert.match(workerSource, /44100/u);
  assert.match(workerSource, /\.wasmPaths=\{wasm:/u);
  assert.match(workerSource, /crossOriginIsolated/u);
  assert.match(workerSource, /hardwareConcurrency/u);
  assert.match(workerSource, /Warming the offline voice/u);
  assert.match(workerSource, /backend_failed/u);
  assert.match(workerSource, /ERR_ORT_WASM_RUN_CANCELED/u);
  assert.match(workerSource, /wasm-run-start/u);
  assert.match(workerSource, /wasm-run-end/u);
  assert.match(workerSource, /sessionGeneration/u);
  assert.match(workerSource, /\.numThreads\s*=\s*1/u);
  assert.match(workerSource, /\.proxy\s*=\s*!1/u);
});
