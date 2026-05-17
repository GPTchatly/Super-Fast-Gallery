import sharp from "sharp";
import pLimit from "p-limit";
import type { ScannedImage } from "./scanner.ts";

export type LodConfig = {
  id: string;             // "h50", "h100", etc.
  height: number;
};

/**
 * Thumbnails are kept in RAW RGB form (3 channels, uncompressed) for the
 * atlas compositing stage. This avoids the double encode/decode roundtrip
 * we used to incur (thumbgen→AVIF→atlas.composite→decode→atlas.AVIF), which
 * cost ~2-3x build time. Raw RGB takes more peak RAM during builds — for
 * very large galleries (>250k images) prefer streaming thumbs to disk
 * between stages instead.
 */
export type GeneratedThumb = {
  imageId: number;
  lodId: string;
  width: number;
  height: number;
  data: Buffer;            // raw RGB bytes, width*height*3
  channels: 3;
};

const DEFAULT_LODS: LodConfig[] = [
  { id: "h50",  height: 50  },
  { id: "h100", height: 100 },
  { id: "h200", height: 200 },
  { id: "h400", height: 400 },
];

export async function generateThumbnails(
  images: ScannedImage[],
  lods: LodConfig[] = DEFAULT_LODS,
  concurrency = 6,
): Promise<Map<string, GeneratedThumb[]>> {
  const byLod = new Map<string, GeneratedThumb[]>(
    lods.map((l) => [l.id, []])
  );

  const limit = pLimit(concurrency);
  let done = 0;

  const tasks = images.flatMap((img) =>
    lods.map((lod) =>
      limit(async () => {
        try {
          const thumbWidth = Math.max(
            1,
            Math.round((img.originalWidth / img.originalHeight) * lod.height)
          );

          const { data, info } = await sharp(img.absolutePath)
            .rotate()                            // auto-orient from EXIF
            .resize({
              width: thumbWidth,
              height: lod.height,
              fit: "fill",
              kernel: "lanczos3",
            })
            .removeAlpha()                       // ensure 3-channel output
            .raw()
            .toBuffer({ resolveWithObject: true });

          byLod.get(lod.id)!.push({
            imageId: img.imageId,
            lodId: lod.id,
            width: info.width,
            height: info.height,
            data,
            channels: 3,
          });
        } catch (err) {
          console.warn(
            `[thumbgen] Failed ${img.relativePath} @ ${lod.id}:`,
            (err as Error).message
          );
        }

        done++;
        if (done % 50 === 0 || done === images.length * lods.length) {
          const pct = ((done / (images.length * lods.length)) * 100).toFixed(1);
          process.stdout.write(`\r[thumbgen] ${done}/${images.length * lods.length} (${pct}%)   `);
        }
      })
    )
  );

  await Promise.all(tasks);
  console.log();

  for (const list of byLod.values()) {
    list.sort((a, b) => a.imageId - b.imageId);
  }

  return byLod;
}

export { DEFAULT_LODS };
