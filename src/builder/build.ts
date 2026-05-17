/**
 * build.ts — Main entry point for the Gallery build pipeline.
 *
 * Usage:
 *   node --experimental-strip-types src/builder/build.ts \
 *     --source ./my-photos \
 *     --out ./public/galleries/my-gallery \
 *     --id my-gallery \
 *     --title "My Gallery"
 *
 * The build pipeline:
 *   1. Scan source directory for images
 *   2. Generate LOD thumbnails (in memory)
 *   3. Pack thumbnails into AVIF sprite atlases
 *   4. Write _sprite.json manifest + _imagemap.bin
 *   5. Atomically publish to output directory
 */

import path from "node:path";
import fs from "node:fs/promises";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
function ROOT_DIR() { return path.resolve(__dirname, "../../"); }
import { scanDirectory } from "./scanner.ts";
import { generateThumbnails, DEFAULT_LODS } from "./thumbgen.ts";
import { buildAtlasForLod } from "./atlas.ts";
import { writeManifest } from "./manifest.ts";
import { copyOriginals, writeOriginalsBin } from "./originals.ts";
import sharp from "sharp";
import pLimit from "p-limit";

// ── CLI argument parsing ───────────────────────────────────────────────────────
const { values: args } = parseArgs({
  options: {
    source: { type: "string", short: "s", default: "./photos" },
    out:    { type: "string", short: "o", default: "./public/galleries/demo" },
    id:     { type: "string", default: "demo" },
    title:  { type: "string", default: "Demo Gallery" },
    lods:   { type: "string", default: "h50,h100,h200,h400" },  // comma-separated
    concurrency: { type: "string", default: "6" },
    "no-originals": { type: "boolean", default: false },
  },
});

async function main() {
  const startTime = Date.now();
  const sourceDir = path.resolve(args.source!);
  const outDir    = path.resolve(args.out!);
  const tempDir   = outDir + ".tmp-build";
  const galleryId = args.id!;
  // Hash cache lives in .cache/ at the project root — never inside the
  // deploy output, never committed, but persists across local rebuilds.
  const cacheDir  = path.resolve(ROOT_DIR(), ".cache");
  await fs.mkdir(cacheDir, { recursive: true });
  const title     = args.title!;
  const concurrency = parseInt(args.concurrency!, 10);
  const includeOriginals = !args["no-originals"];

  const requestedLodIds = new Set(args.lods!.split(",").map((s) => s.trim()));
  const lods = DEFAULT_LODS.filter((l) => requestedLodIds.has(l.id));

  if (lods.length === 0) {
    console.error("[build] No valid LOD levels specified. Use e.g. --lods h50,h100,h200");
    process.exit(1);
  }

  console.log(`\n${"─".repeat(60)}`);
  console.log(` Gallery Builder`);
  console.log(`${"─".repeat(60)}`);
  console.log(` Source  : ${sourceDir}`);
  console.log(` Output  : ${outDir}`);
  console.log(` Gallery : ${galleryId} — "${title}"`);
  console.log(` LODs    : ${lods.map((l) => l.id).join(", ")}`);
  console.log(` Originals : ${includeOriginals ? "yes (lightbox + download)" : "no"}`);
  console.log(`${"─".repeat(60)}\n`);

  // ── Step 1: Scan ────────────────────────────────────────────────────────────
  console.log("Step 1/4  Scanning source directory…");
  const images = await scanDirectory(sourceDir);
  if (images.length === 0) {
    console.error(`[build] No images found in ${sourceDir}. Exiting.`);
    process.exit(1);
  }

  // ── Step 2: Generate thumbnails ─────────────────────────────────────────────
  console.log(`\nStep 2/4  Generating LOD thumbnails (${images.length} × ${lods.length} levels)…`);
  const thumbsByLod = await generateThumbnails(images, lods, concurrency);

  // ── Step 3: Build atlases ───────────────────────────────────────────────────
  console.log(`\nStep 3/4  Building sprite atlases…`);
  await fs.rm(tempDir, { recursive: true, force: true });
  await fs.mkdir(tempDir, { recursive: true });
  const galleryDir = path.join(tempDir, "gallery");

  const atlasResults = [];
  for (const lod of lods) {
    const thumbs = thumbsByLod.get(lod.id) ?? [];
    const result = await buildAtlasForLod(lod.id, thumbs, galleryDir);
    atlasResults.push(result);
    // Free raw RGB buffers for this LOD before starting the next — peak RAM
    // is now dominated by a single LOD's pixels instead of all four combined.
    thumbsByLod.delete(lod.id);
  }

  // ── Step 4a: Copy untouched originals (parallelizable with previews) ────────
  // Done BEFORE writeManifest so the manifest can declare `originals` correctly.
  let originalsTask: Promise<void> = Promise.resolve();
  if (includeOriginals) {
    console.log(`\nStep 4a  Copying originals + computing content hashes…`);
    const originalsDir = path.join(tempDir, "originals");
    const hashCacheIn  = path.join(cacheDir, `${galleryId}.hash-cache.json`);
    const hashCacheOut = path.join(cacheDir, `${galleryId}.hash-cache.json`);
    originalsTask = (async () => {
      const entries = await copyOriginals(images, originalsDir, hashCacheIn, hashCacheOut, concurrency);
      await writeOriginalsBin(entries, path.join(galleryDir, "_originals.bin"));
    })();
  }

  // ── Step 4b: Write manifest ─────────────────────────────────────────────────
  console.log(`\nStep 4b  Writing manifest files…`);
  await writeManifest(galleryId, title, images, atlasResults, galleryDir, {
    originalsEnabled: includeOriginals,
  });

  // ── Step 5: 1920px lightbox preview JPEGs ──────────────────────────────────
  console.log(`\nStep 5  Processing lightbox preview images (1920px)…`);
  const imagesDir = path.join(tempDir, "images");
  await fs.mkdir(imagesDir, { recursive: true });
  
  const limitFull = pLimit(concurrency);
  let doneFull = 0;
  const fullTasks = images.map((img) => 
    limitFull(async () => {
      try {
        const outPath = path.join(imagesDir, `${String(img.imageId).padStart(8, "0")}.jpg`);
        await sharp(img.absolutePath)
          .rotate()
          .resize({ width: 1920, height: 1920, fit: "inside", withoutEnlargement: true })
          .jpeg({ quality: 80, progressive: true })
          .toFile(outPath);
      } catch (err) {
        console.warn(`[build] Failed full image ${img.relativePath}:`, err.message);
      }
      doneFull++;
      if (doneFull % 10 === 0 || doneFull === images.length) {
        process.stdout.write(`\r[build] ${doneFull}/${images.length}   `);
      }
    })
  );
  await Promise.all(fullTasks);
  console.log();

  // Wait for originals step (started earlier; runs in parallel with previews)
  await originalsTask;

  // Write the gallery HTML shell
  await writeGalleryShell(tempDir, galleryId, title);

  // Generate _headers and vercel.json at the public root (idempotent, only
  // writes once — never overwrites user edits).
  await ensureCdnConfig(path.join(ROOT_DIR(), "public"));

  // ── Atomic publish ──────────────────────────────────────────────────────────
  await fs.rm(outDir, { recursive: true, force: true });
  await fs.rename(tempDir, outDir);

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\n✅ Build complete in ${elapsed}s → ${outDir}\n`);
}

async function writeGalleryShell(dir: string, galleryId: string, title: string) {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <meta name="description" content="Gallery: ${title}">
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { height: 100%; background: #111; color: #eee; font-family: system-ui, sans-serif; }
    #app { height: 100%; }
    #gallery-canvas { display: block; width: 100%; }
    #loading {
      position: fixed; inset: 0; display: flex; flex-direction: column;
      align-items: center; justify-content: center; gap: 16px;
      background: #111; z-index: 100;
    }
    #loading h1 { font-size: 1.1rem; font-weight: 400; opacity: 0.7; }
    .spinner {
      width: 36px; height: 36px; border: 3px solid #333;
      border-top-color: #eee; border-radius: 50%;
      animation: spin 0.8s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
  </style>
</head>
<body>
  <div id="app">
    <div id="loading">
      <div class="spinner"></div>
      <h1>Loading gallery…</h1>
    </div>
    <canvas id="gallery-canvas"></canvas>
  </div>
  <script type="module" src="/viewer/viewer.js"></script>
  <script>
    window.__GALLERY_ID__ = ${JSON.stringify(galleryId)};
    window.__GALLERY_MANIFEST_URL__ = "./gallery/_sprite.json";
    window.__GALLERY_IMAGEMAP_URL__ = "./gallery/_imagemap.bin";
  </script>
</body>
</html>`;
  await fs.writeFile(path.join(dir, "index.html"), html, "utf-8");
}

// ─── CDN configuration files ─────────────────────────────────────────────────
// We write these ONCE at the public root and never overwrite, so users can
// hand-edit them without losing changes on rebuilds.
async function ensureCdnConfig(publicRoot: string): Promise<void> {
  const headersPath = path.join(publicRoot, "_headers");
  try { await fs.access(headersPath); } catch {
    const content = `# Generated by goodgallery — safe to edit.
# Applies to CloudFlare Pages, Netlify, and any host that reads _headers.
#
# Originals are content-hash-cache-busted via ?h={hash}, so they can be
# served with very long TTLs without risking stale content after rebuilds.

/galleries/*/originals/*
  Cache-Control: public, max-age=31536000, immutable, s-maxage=31536000

/galleries/*/images/*
  Cache-Control: public, max-age=31536000, immutable, s-maxage=31536000

/galleries/*/gallery/sprite-*.avif
  Cache-Control: public, max-age=31536000, immutable

/galleries/*/gallery/_imagemap.bin
  Cache-Control: public, max-age=31536000, immutable

/galleries/*/gallery/_originals.bin
  Cache-Control: public, max-age=31536000, immutable

/galleries/*/gallery/_sprite.json
  Cache-Control: public, max-age=60, must-revalidate

/galleries/*/index.html
  Cache-Control: no-cache
`;
    await fs.writeFile(headersPath, content, "utf-8");
    console.log(`[build] wrote ${headersPath}`);
  }

  const vercelPath = path.join(ROOT_DIR(), "vercel.json");
  try { await fs.access(vercelPath); } catch {
    const config = {
      headers: [
        {
          source: "/galleries/(.*)/originals/(.*)",
          headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable, s-maxage=31536000" }],
        },
        {
          source: "/galleries/(.*)/images/(.*)",
          headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable, s-maxage=31536000" }],
        },
        {
          source: "/galleries/(.*)/gallery/sprite-(.*).avif",
          headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
        },
        {
          source: "/galleries/(.*)/gallery/_(imagemap|originals).bin",
          headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
        },
        {
          source: "/galleries/(.*)/gallery/_sprite.json",
          headers: [{ key: "Cache-Control", value: "public, max-age=60, must-revalidate" }],
        },
      ],
    };
    await fs.writeFile(vercelPath, JSON.stringify(config, null, 2), "utf-8");
    console.log(`[build] wrote ${vercelPath}`);
  }
}

main().catch((err) => {
  console.error("[build] Fatal error:", err);
  process.exit(1);
});
