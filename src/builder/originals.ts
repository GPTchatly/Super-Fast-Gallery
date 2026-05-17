/**
 * originals.ts — Copies untouched source files to the gallery output
 * and emits `_originals.bin` (per-image hash / extension / filename).
 *
 * Per-image content hashing is content-addressed: rebuilding with unchanged
 * photos produces identical hashes → identical URLs → 100% CDN cache hits.
 *
 * A persistent hash cache (.hash-cache.json) keyed by absolutePath+mtime+size
 * avoids re-hashing unchanged files across rebuilds.
 *
 * Binary format of _originals.bin (little-endian):
 *
 *   HEADER (12 bytes)
 *     magic       : 4 bytes  "ORIG"
 *     imageCount  : Uint32
 *     dataOffset  : Uint32   start of data section
 *
 *   INDEX TABLE (imageCount × 4 bytes)
 *     Uint32 byte-offset (relative to start of data section) per imageId
 *
 *   DATA SECTION (contiguous records)
 *     hash       : 8 bytes
 *     sizeBytes  : Uint32
 *     extLen     : Uint8        (1–8)
 *     ext        : extLen bytes ASCII (e.g. "jpg", "heic")
 *     nameLen    : Uint16
 *     name       : nameLen bytes UTF-8 (original filename incl. extension)
 */

import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import pLimit from "p-limit";
import type { ScannedImage } from "./scanner.ts";

export type OriginalEntry = {
  imageId: number;
  filename: string;   // original basename including extension
  ext: string;        // lowercased extension (no dot)
  hash: string;       // 16-hex-char (8 bytes) truncated sha-1
  sizeBytes: number;
};

type HashCacheRecord = { mtimeMs: number; size: number; hash: string };
type HashCache = Record<string, HashCacheRecord>;

async function loadHashCache(cachePath: string): Promise<HashCache> {
  try {
    const data = await fs.readFile(cachePath, "utf-8");
    return JSON.parse(data);
  } catch {
    return {};
  }
}

async function saveHashCache(cachePath: string, cache: HashCache): Promise<void> {
  try {
    await fs.writeFile(cachePath, JSON.stringify(cache), "utf-8");
  } catch (e) {
    console.warn("[originals] failed to save hash cache:", (e as Error).message);
  }
}

function hashFile(absolutePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hasher = crypto.createHash("sha1");
    const stream = createReadStream(absolutePath);
    stream.on("data", (chunk) => hasher.update(chunk as Buffer));
    stream.on("error", reject);
    stream.on("end", () => resolve(hasher.digest("hex").slice(0, 16)));
  });
}

export async function copyOriginals(
  images: ScannedImage[],
  outDir: string,
  hashCachePathIn: string,
  hashCachePathOut: string,
  concurrency = 8,
): Promise<OriginalEntry[]> {
  await fs.mkdir(outDir, { recursive: true });
  const oldCache = await loadHashCache(hashCachePathIn);
  const newCache: HashCache = {};

  const limit = pLimit(concurrency);
  const entries: (OriginalEntry | undefined)[] = new Array(images.length);
  let done = 0;
  let cacheHits = 0;

  const tasks = images.map((img, i) =>
    limit(async () => {
      try {
        const stat = await fs.stat(img.absolutePath);
        const cached = oldCache[img.relativePath];

        let hash: string;
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          hash = cached.hash;
          cacheHits++;
        } else {
          hash = await hashFile(img.absolutePath);
        }
        newCache[img.relativePath] = { mtimeMs: stat.mtimeMs, size: stat.size, hash };

        const filename = path.basename(img.absolutePath);
        const rawExt = path.extname(filename).slice(1).toLowerCase();
        const ext = rawExt || "bin";
        const outName = `${String(img.imageId).padStart(8, "0")}.${ext}`;
        const outPath = path.join(outDir, outName);
        await fs.copyFile(img.absolutePath, outPath);

        entries[i] = { imageId: img.imageId, filename, ext, hash, sizeBytes: stat.size };
      } catch (err) {
        console.warn(`[originals] Failed ${img.relativePath}:`, (err as Error).message);
      }
      done++;
      if (done % 10 === 0 || done === images.length) {
        process.stdout.write(`\r[originals] ${done}/${images.length}   `);
      }
    })
  );

  await Promise.all(tasks);
  console.log(`\n[originals] hash-cache hits: ${cacheHits}/${images.length}`);
  await saveHashCache(hashCachePathOut, newCache);

  return entries.filter((e): e is OriginalEntry => e !== undefined)
    .sort((a, b) => a.imageId - b.imageId);
}

export async function writeOriginalsBin(
  entries: OriginalEntry[],
  outPath: string,
): Promise<void> {
  const encoder = new TextEncoder();
  const enc = entries.map((e) => ({
    e,
    nameBytes: encoder.encode(e.filename),
    extBytes: encoder.encode(e.ext),
  }));

  const headerBytes = 12;
  const indexBytes = entries.length * 4;
  const recordSizes = enc.map((r) => 8 + 4 + 1 + r.extBytes.length + 2 + r.nameBytes.length);
  const dataBytes = recordSizes.reduce((a, b) => a + b, 0);
  const totalBytes = headerBytes + indexBytes + dataBytes;

  const buf = Buffer.alloc(totalBytes);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  // Header: magic "ORIG" written byte-by-byte to avoid endian confusion
  buf[0] = 0x4f; buf[1] = 0x52; buf[2] = 0x49; buf[3] = 0x47;
  view.setUint32(4, entries.length, true);
  view.setUint32(8, headerBytes + indexBytes, true);

  let cursor = 0;  // offset within data section
  for (let i = 0; i < enc.length; i++) {
    view.setUint32(headerBytes + i * 4, cursor, true);

    const abs = headerBytes + indexBytes + cursor;
    const { e, extBytes, nameBytes } = enc[i];

    // hash: 8 bytes parsed from 16 hex chars
    for (let j = 0; j < 8; j++) {
      buf[abs + j] = parseInt(e.hash.slice(j * 2, j * 2 + 2), 16);
    }
    view.setUint32(abs + 8, e.sizeBytes, true);
    buf[abs + 12] = extBytes.length;
    buf.set(extBytes, abs + 13);
    const nameOff = abs + 13 + extBytes.length;
    view.setUint16(nameOff, nameBytes.length, true);
    buf.set(nameBytes, nameOff + 2);

    cursor += recordSizes[i];
  }

  await fs.writeFile(outPath, buf);
  console.log(`[originals] Wrote ${outPath} (${(totalBytes / 1024).toFixed(1)} KB)`);
}
