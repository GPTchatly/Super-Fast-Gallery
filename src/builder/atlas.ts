import path from "node:path";
import fs from "node:fs/promises";
import sharp from "sharp";
import { shelfPack, countAtlases, type PlacedRect, type PackerConfig } from "./packer.ts";
import type { GeneratedThumb } from "./thumbgen.ts";

export type AtlasResult = {
  lodId: string;
  atlasCount: number;
  atlasWidth: number;
  atlasHeight: number;
  /** Map from imageId → PlacedRect (contains atlasIndex, x, y, w, h) */
  placement: Map<number, PlacedRect>;
};

const ATLAS_CONFIG: PackerConfig = {
  atlasWidth: 2048,
  atlasHeight: 2048,
  padding: 1,
};

/**
 * Takes all generated thumbnails for a single LOD level, packs them into
 * sprite atlases, writes AVIF files to `outDir`, and returns placement data.
 */
export async function buildAtlasForLod(
  lodId: string,
  thumbs: GeneratedThumb[],
  outDir: string
): Promise<AtlasResult> {
  console.log(`[atlas] Building "${lodId}" from ${thumbs.length} thumbnails…`);

  // ── 1. Shelf-pack to get coordinates ──────────────────────────────────────
  const rects = thumbs.map((t) => ({ imageId: t.imageId, w: t.w, h: t.height }));

  // Alias w/h correctly (GeneratedThumb uses .width, packer uses .w)
  const packRects = thumbs.map((t) => ({
    imageId: t.imageId,
    w: t.width,
    h: t.height,
  }));

  const placed = shelfPack(packRects, ATLAS_CONFIG);
  const atlasCount = countAtlases(placed);
  console.log(`[atlas] "${lodId}" → ${atlasCount} atlas file(s)`);

  // Build lookup for quick access
  const thumbByImageId = new Map<number, GeneratedThumb>(
    thumbs.map((t) => [t.imageId, t])
  );
  const placedByAtlas = new Map<number, PlacedRect[]>();
  for (const p of placed) {
    if (!placedByAtlas.has(p.atlasIndex)) placedByAtlas.set(p.atlasIndex, []);
    placedByAtlas.get(p.atlasIndex)!.push(p);
  }

  // ── 2. Composite each atlas and write to disk ─────────────────────────────
  await fs.mkdir(outDir, { recursive: true });

  for (const [atlasIdx, sprites] of placedByAtlas) {
    // Composite raw RGB thumb buffers directly — no per-thumb decode.
    const compositeInputs: sharp.OverlayOptions[] = [];
    for (const sp of sprites) {
      const thumb = thumbByImageId.get(sp.imageId);
      if (!thumb) continue;
      compositeInputs.push({
        input: thumb.data,
        raw: { width: thumb.width, height: thumb.height, channels: 3 },
        top: sp.y,
        left: sp.x,
      });
    }

    const filename = `sprite-${lodId}-${atlasIdx}.avif`;
    const outPath = path.join(outDir, filename);

    await sharp({
      create: {
        width: ATLAS_CONFIG.atlasWidth,
        height: ATLAS_CONFIG.atlasHeight,
        channels: 3,
        background: { r: 0, g: 0, b: 0 },
      },
    })
      .composite(compositeInputs)
      .avif({ quality: 65, effort: 3 })
      .toFile(outPath);

    process.stdout.write(`\r[atlas] "${lodId}" wrote atlas ${atlasIdx + 1}/${atlasCount}   `);
  }
  console.log();

  // ── 3. Return placement map ───────────────────────────────────────────────
  const placement = new Map<number, PlacedRect>(
    placed.map((p) => [p.imageId, p])
  );

  return {
    lodId,
    atlasCount,
    atlasWidth: ATLAS_CONFIG.atlasWidth,
    atlasHeight: ATLAS_CONFIG.atlasHeight,
    placement,
  };
}
