import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import type { ScannedImage } from "./scanner.ts";
import type { AtlasResult } from "./atlas.ts";
import type { GalleryManifest, ImageRecord } from "../shared/types.ts";
import {
  BINARY_HEADER_BYTES,
  BINARY_IMAGE_FIXED_BYTES,
  BINARY_LOD_BYTES,
} from "../shared/types.ts";

/**
 * Writes `_sprite.json` manifest and `_imagemap.bin` binary index to outDir.
 */
export async function writeManifest(
  galleryId: string,
  title: string,
  images: ScannedImage[],
  atlasResults: AtlasResult[],
  outDir: string,
  opts: { originalsEnabled?: boolean } = {},
): Promise<void> {
  await fs.mkdir(outDir, { recursive: true });

  // ── 1. Build the JSON manifest ─────────────────────────────────────────────
  const manifest: GalleryManifest = {
    schemaVersion: 1,
    galleryId,
    title,
    generatedAt: new Date().toISOString(),
    buildId: "",                 // filled in once imagemap is hashed (see below)
    imageCount: images.length,
    defaultSort: "filename-asc",
    atlas: {
      format: "avif",
      basePath: "gallery/",
      levels: atlasResults.map((ar) => ({
        id: ar.lodId,
        thumbnailHeight: parseInt(ar.lodId.replace("h", ""), 10),
        filePattern: `sprite-${ar.lodId}-{atlasIndex}.avif`,
        atlasCount: ar.atlasCount,
        atlasWidth: ar.atlasWidth,
        atlasHeight: ar.atlasHeight,
      })),
    },
    binaryMaps: {
      imageMap: "_imagemap.bin",
      imageMapEncoding: "little-endian uint32/uint16 (see shared/types.ts)",
    },
    fullImage: {
      pathPattern: "images/{imageId}.jpg",
    },
    ...(opts.originalsEnabled
      ? {
          originals: {
            basePath: "originals/",
            pathPattern: "{imageId}.{ext}",
            metadata: "_originals.bin",
          },
        }
      : {}),
    ui: {
      minThumbHeight: 50,
      maxThumbHeight: 800,
      defaultThumbHeight: 150,
      spacing: 4,
    },
  };

  // ── 2. Build the binary imagemap ───────────────────────────────────────────
  const levelCount = atlasResults.length;
  const bytesPerImage = BINARY_IMAGE_FIXED_BYTES + levelCount * BINARY_LOD_BYTES;
  const totalBytes = BINARY_HEADER_BYTES + images.length * bytesPerImage;

  const buf = Buffer.alloc(totalBytes, 0);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  let offset = 0;

  // Header
  view.setUint32(offset, images.length, true); offset += 4;
  view.setUint32(offset, levelCount, true);    offset += 4;

  // Per-image rows
  for (const img of images) {
    view.setUint32(offset, img.imageId, true);         offset += 4;
    view.setUint16(offset, img.originalWidth, true);   offset += 2;
    view.setUint16(offset, img.originalHeight, true);  offset += 2;

    for (const ar of atlasResults) {
      const placed = ar.placement.get(img.imageId);
      if (placed) {
        view.setUint16(offset, placed.atlasIndex, true); offset += 2;
        view.setUint16(offset, placed.x, true);          offset += 2;
        view.setUint16(offset, placed.y, true);          offset += 2;
        view.setUint16(offset, placed.w, true);          offset += 2;
        view.setUint16(offset, placed.h, true);          offset += 2;
      } else {
        // Image not packed in this level (error fallback — write zeros)
        offset += 10;
      }
    }
  }

  const binPath = path.join(outDir, "_imagemap.bin");
  await fs.writeFile(binPath, buf);
  const sizeMB = (totalBytes / 1024 / 1024).toFixed(2);
  console.log(`[manifest] Wrote ${binPath} (${sizeMB} MB, ${images.length} images × ${levelCount} LODs)`);

  // ── 3. Compute buildId from the imagemap bytes and write the manifest ─────
  // The imagemap content is a deterministic function of (image set × LOD set ×
  // packing). Identical inputs → identical bytes → identical buildId →
  // cache hit. Any rebuild that changes layout, photos, or LODs produces a
  // new buildId, which the viewer threads into atlas/imagemap URLs as `?v=`
  // to bust the browser's `immutable` cache.
  manifest.buildId = crypto.createHash("sha1").update(buf).digest("hex").slice(0, 12);

  const manifestPath = path.join(outDir, "_sprite.json");
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf-8");
  console.log(`[manifest] Wrote ${manifestPath} (buildId=${manifest.buildId})`);
}
