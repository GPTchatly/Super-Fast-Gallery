import path from "node:path";
import fs from "node:fs/promises";
import fg from "fast-glob";
import sharp from "sharp";

export type ScannedImage = {
  imageId: number;
  absolutePath: string;
  relativePath: string;  // relative to source dir
  originalWidth: number;
  originalHeight: number;
  fileHash: string;      // sha1 of mtime+size for stable re-use
  mtime: number;
};

const IMAGE_EXTENSIONS = ["jpg", "jpeg", "png", "webp", "tiff", "avif", "heic"];

/**
 * Recursively scans `sourceDir` for images, extracts metadata via Sharp,
 * and returns a stable-ID sorted array of ScannedImage records.
 *
 * IDs are assigned by sorting filenames lexicographically, ensuring
 * a consistent order across re-scans when files haven't changed.
 */
export async function scanDirectory(sourceDir: string): Promise<ScannedImage[]> {
  const absSource = path.resolve(sourceDir);
  console.log(`[scanner] Scanning: ${absSource}`);

  const pattern = `**/*.{${IMAGE_EXTENSIONS.join(",")}}`;
  const files = await fg(pattern, {
    cwd: absSource,
    caseSensitiveMatch: false,
    absolute: false,
    onlyFiles: true,
    followSymbolicLinks: false,
  });

  // Sort for stable ID assignment
  files.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  console.log(`[scanner] Found ${files.length} image(s)`);

  const results: ScannedImage[] = [];
  let errors = 0;

  for (let i = 0; i < files.length; i++) {
    const relativePath = files[i];
    const absolutePath = path.join(absSource, relativePath);

    try {
      const stat = await fs.stat(absolutePath);
      const meta = await sharp(absolutePath).metadata();

      // Validate we got dimensions
      if (!meta.width || !meta.height) {
        console.warn(`[scanner] Skipping (no dimensions): ${relativePath}`);
        errors++;
        continue;
      }

      // A cheap "hash" from mtime + size — good enough to detect changes
      // without reading entire file bytes
      const fileHash = `${stat.mtimeMs.toFixed(0)}-${stat.size}`;

      results.push({
        imageId: i - errors,      // sequential, 0-indexed, skips errors
        absolutePath,
        relativePath,
        originalWidth: meta.width,
        originalHeight: meta.height,
        fileHash,
        mtime: stat.mtimeMs,
      });
    } catch (err) {
      console.warn(`[scanner] Error reading ${relativePath}:`, (err as Error).message);
      errors++;
    }
  }

  // Re-assign IDs cleanly after error-skip accounting
  results.forEach((img, idx) => { img.imageId = idx; });

  console.log(`[scanner] Scanned ${results.length} valid images (${errors} skipped)`);
  return results;
}
