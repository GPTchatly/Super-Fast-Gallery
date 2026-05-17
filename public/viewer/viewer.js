/**
 * viewer.js — allocation-free render loop with progressive LOD.
 *
 * Per-frame pipeline:
 *   1. Binary-search visible range over Uint32Array y / Uint16Array h
 *   2. Compute scroll velocity. During fast flings, do not trigger new loads —
 *      just render whatever is currently in cache (avoids wasting decode
 *      budget on atlases that scroll past before they finish).
 *   3. Pass 1: per visible image, pick the best available LOD. Try target,
 *      then walk coarser levels (a pinned master/h50 level is always present
 *      so every image renders SOMETHING — Google Photos style progressive
 *      sharpening). Bucket sprites by GPU texture.
 *   4. Pass 2: write instance floats directly into renderer.instanceData,
 *      bucketed by batch (one batch = one bitmap = one drawArraysInstanced).
 *   5. renderer.renderBatches() — one bufferSubData + N draws.
 *
 * No per-frame heap allocations.
 */

import { parseBinaryImageMap } from "./binary-parser.js";
import { computeJustifiedLayout, findFirstVisible, findVisibleRange } from "./layout.js";
import { AtlasCache } from "./atlas-cache.js";
import { selectLod } from "./lod-selector.js";
import { WebGLRenderer } from "./webgl-renderer.js";
import { Lightbox } from "./lightbox.js";
import { OriginalsLoader } from "./originals-loader.js";

const GALLERY_ID   = window.__GALLERY_ID__ ?? "demo";
const MANIFEST_URL = window.__GALLERY_MANIFEST_URL__ ?? "./gallery/_sprite.json";
const IMAGEMAP_URL = window.__GALLERY_IMAGEMAP_URL__ ?? "./gallery/_imagemap.bin";

const MAX_VISIBLE = 16384;
const MAX_BATCHES = 128;

// ─── State ────────────────────────────────────────────────────────────────────
let manifest    = null;
let imageMap    = null;
let layout      = null;
let scrollTop   = 0;
let lastScrollY = 0;
let frame       = 0;
let renderer    = null;
let lightbox    = null;
let originalsLoader = null;
let galleryBase = "";       // absolute URL prefix for the gallery directory
const cache     = new AtlasCache();

// Sorted level IDs (smallest LOD first). Cached to avoid per-frame work.
let sortedLevelIds = null;     // string[]
let sortedLevelIdx = null;     // Int32Array — maps sorted slot → manifest index
let masterLevelId  = null;

// Scratch buffers — reused every frame
const visibleLevelIdx = new Int32Array(MAX_VISIBLE);     // chosen manifest-level idx per visible image
const visibleBatch    = new Int32Array(MAX_VISIBLE);     // batch slot per visible, or -1

const batchBitmaps      = new Array(MAX_BATCHES);
const batchLevelIdx     = new Int32Array(MAX_BATCHES);
const batchCounts       = new Uint32Array(MAX_BATCHES);
const batchOffsetsBytes = new Uint32Array(MAX_BATCHES);
const batchWriteCursor  = new Uint32Array(MAX_BATCHES);
const batchTextures     = new Array(MAX_BATCHES);
const batchInvAtlasW    = new Float32Array(MAX_BATCHES);
const batchInvAtlasH    = new Float32Array(MAX_BATCHES);

// ─── DOM ─────────────────────────────────────────────────────────────────────
const canvas    = document.getElementById("gallery-canvas");
const loadingEl = document.getElementById("loading");

// ─── Bootstrap ────────────────────────────────────────────────────────────────
async function init() {
  try {
    renderer = new WebGLRenderer(canvas);
    lightbox = new Lightbox();

    // Sequential fetch is correct here: the manifest carries the buildId
    // cache-bust token, which must be appended to the imagemap URL to avoid
    // serving a stale (browser-cached, `immutable`-tagged) binary against a
    // freshly rebuilt gallery.
    const manifestResp = await fetch(MANIFEST_URL);
    if (!manifestResp.ok) throw new Error(`Manifest HTTP ${manifestResp.status}`);
    manifest = await manifestResp.json();

    const v = manifest.buildId ? `?v=${manifest.buildId}` : "";
    const imapResp = await fetch(IMAGEMAP_URL + v);
    if (!imapResp.ok) throw new Error(`ImageMap HTTP ${imapResp.status}`);
    const buffer = await imapResp.arrayBuffer();
    imageMap = parseBinaryImageMap(buffer);

    console.log(`[viewer] Loaded ${imageMap.imageCount} images, ${imageMap.levelCount} LODs (buildId=${manifest.buildId || "n/a"})`);

    // Build sorted-by-height level index (ascending).
    const ascending = manifest.atlas.levels
      .map((l, idx) => ({ idx, h: l.thumbnailHeight }))
      .sort((a, b) => a.h - b.h);
    sortedLevelIds = ascending.map((e) => manifest.atlas.levels[e.idx].id);
    sortedLevelIdx = new Int32Array(ascending.map((e) => e.idx));
    masterLevelId = sortedLevelIds[0];

    const manifestAbsUrl = new URL(MANIFEST_URL, window.location.href).href;
    const atlasBase = manifestAbsUrl.replace(/_sprite\.json$/, "");
    // Gallery base = parent of the `gallery/` subdir (containing images/ and originals/).
    galleryBase = atlasBase.replace(/gallery\/$/, "");
    cache.init(atlasBase, manifest, (bmp) => renderer.deleteTexture(bmp), {
      cacheBust: manifest.buildId || "",
    });

    if (manifest.originals) {
      const v = manifest.buildId ? `?v=${manifest.buildId}` : "";
      originalsLoader = new OriginalsLoader(atlasBase + manifest.originals.metadata + v);
    }

    // Pin the smallest LOD so every visible image always has *some* texture.
    // Master LOD is tiny on disk + in VRAM (h50 typically fits in one or two
    // 2048² atlases for the entire gallery).
    cache.pinLevel(masterLevelId);

    recomputeLayout();

    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onResize);
    canvas.addEventListener("click", onCanvasClick);

    loadingEl.style.display = "none";
    requestAnimationFrame(renderLoop);
  } catch (err) {
    loadingEl.querySelector("h1").textContent = "Failed to load gallery: " + err.message;
    console.error("[viewer] Init failed:", err);
  }
}

// ─── Layout ──────────────────────────────────────────────────────────────────
function recomputeLayout() {
  if (!imageMap) return;
  const dpr = window.devicePixelRatio || 1;
  const cssWidth = window.innerWidth;

  canvas.width  = cssWidth * dpr;
  canvas.height = window.innerHeight * dpr;
  canvas.style.width  = cssWidth + "px";
  canvas.style.height = window.innerHeight + "px";

  layout = computeJustifiedLayout(
    imageMap.imageCount,
    imageMap.aspects,
    {
      containerWidth: cssWidth,
      targetRowHeight: manifest.ui.defaultThumbHeight,
      spacing: manifest.ui.spacing,
      allowIncompleteLastRow: true,
    }
  );

  document.body.style.height = layout.totalHeight + "px";
  canvas.style.position = "fixed";
  canvas.style.top = "0";
  canvas.style.left = "0";
}

// ─── Scroll & Resize ─────────────────────────────────────────────────────────
function onScroll() { scrollTop = window.scrollY; }

let resizeTimer = null;
function onResize() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(recomputeLayout, 150);
}

// ─── Click / Hit-test ────────────────────────────────────────────────────────
function onCanvasClick(e) {
  if (!layout) return;
  const cssX = e.clientX;
  const cssY = e.clientY + scrollTop;
  const start = findFirstVisible(layout.y, layout.h, cssY, layout.count);
  const { x, y, w, h, count } = layout;
  for (let i = start; i < count; i++) {
    if (y[i] > cssY) break;
    if (cssX >= x[i] && cssX < x[i] + w[i] &&
        cssY >= y[i] && cssY < y[i] + h[i]) {
      openLightbox(i);
      return;
    }
  }
}

function openLightbox(imageId) {
  if (imageId < 0 || imageId >= imageMap.imageCount) return;
  const padded = String(imageId).padStart(8, "0");
  const v = manifest.buildId ? `?v=${manifest.buildId}` : "";
  const previewPath = manifest.fullImage.pathPattern.replace("{imageId}", padded);
  const previewUrl = galleryBase + previewPath + v;

  const opts = { previewUrl };

  if (originalsLoader && manifest.originals) {
    const originalsBase = galleryBase + manifest.originals.basePath;
    opts.loadOriginal = async () => {
      await originalsLoader.load();
      const meta = originalsLoader.get(imageId);
      if (!meta) return null;
      // Content-hash cache-busted — CDN edge stays valid until file bytes change.
      const url = originalsBase + padded + "." + meta.ext + "?h=" + meta.hash;
      return { url, filename: meta.filename, sizeBytes: meta.sizeBytes };
    };
  }

  lightbox.open(opts);
}

// ─── Render Loop ─────────────────────────────────────────────────────────────
function renderLoop() {
  frame++;
  drawFrame();
  requestAnimationFrame(renderLoop);
}

function drawFrame() {
  if (!layout || !manifest) return;

  const dpr = window.devicePixelRatio || 1;
  const cssViewH = window.innerHeight;
  const pixelScrollTop = scrollTop * dpr;
  const overscroll = cssViewH * 0.5;

  // Scroll velocity → throttle new-atlas loads during fast flings.
  // Threshold: >1 viewport per frame ≈ unreadable scroll speed; don't
  // bother kicking off loads that won't paint before the user passes them.
  const velocity = scrollTop - lastScrollY;
  lastScrollY = scrollTop;
  const fastScroll = Math.abs(velocity) > cssViewH;

  const [vStart, vEnd] = findVisibleRange(
    layout.y, layout.h,
    scrollTop - overscroll,
    scrollTop + cssViewH + overscroll,
    layout.count
  );
  const visibleCount = Math.min(vEnd - vStart, MAX_VISIBLE);

  if (visibleCount === 0) {
    renderer.renderBatches(pixelScrollTop, 0, batchTextures, batchCounts, batchOffsetsBytes, 0);
    return;
  }

  // Determine target LOD's slot in the sorted ascending array.
  const targetLevel = selectLod(manifest.atlas.levels, manifest.ui.defaultThumbHeight, dpr);
  let targetSortedSlot = 0;
  for (let s = 0; s < sortedLevelIds.length; s++) {
    if (sortedLevelIds[s] === targetLevel.id) { targetSortedSlot = s; break; }
  }
  const targetManifestIdx = sortedLevelIdx[targetSortedSlot];

  // Always trigger loads for target-LOD atlases that visible images need.
  // We do this in a tight pass first so all decodes can kick off in parallel
  // even before we walk fallbacks.
  if (!fastScroll) {
    for (let v = 0; v < visibleCount; v++) {
      const i = vStart + v;
      const a = imageMap.getAtlasIndex(i, targetManifestIdx);
      cache.get(targetLevel.id, a, frame, true);
    }
  }

  // Pass 1: pick best available LOD per visible image, bucket by bitmap.
  let batchCount = 0;

  for (let v = 0; v < visibleCount; v++) {
    const i = vStart + v;

    // Walk sorted LODs from target down to master.
    let bitmap = null;
    let chosenManifestIdx = -1;
    for (let s = targetSortedSlot; s >= 0; s--) {
      const lvlIdx = sortedLevelIdx[s];
      const a = imageMap.getAtlasIndex(i, lvlIdx);
      const bm = cache.get(sortedLevelIds[s], a, frame, false); // peek-and-touch
      if (bm) { bitmap = bm; chosenManifestIdx = lvlIdx; break; }
    }

    if (!bitmap) { visibleBatch[v] = -1; continue; }

    // Find existing batch for this bitmap (linear scan — batchCount is small).
    let b = -1;
    for (let j = 0; j < batchCount; j++) {
      if (batchBitmaps[j] === bitmap) { b = j; break; }
    }
    if (b < 0) {
      if (batchCount >= MAX_BATCHES) { visibleBatch[v] = -1; continue; }
      b = batchCount++;
      batchBitmaps[b] = bitmap;
      batchLevelIdx[b] = chosenManifestIdx;
      batchCounts[b] = 0;
      const lvlMeta = manifest.atlas.levels[chosenManifestIdx];
      batchInvAtlasW[b] = 1 / lvlMeta.atlasWidth;
      batchInvAtlasH[b] = 1 / lvlMeta.atlasHeight;
    }
    visibleBatch[v] = b;
    visibleLevelIdx[v] = chosenManifestIdx;
    batchCounts[b]++;
  }

  if (batchCount === 0) {
    renderer.renderBatches(pixelScrollTop, 0, batchTextures, batchCounts, batchOffsetsBytes, 0);
    return;
  }

  // Compute offsets + textures
  let totalInstances = 0;
  for (let b = 0; b < batchCount; b++) {
    batchOffsetsBytes[b] = totalInstances * renderer.bytesPerInstance;
    batchTextures[b] = renderer.getTexture(batchBitmaps[b]);
    batchWriteCursor[b] = totalInstances;
    totalInstances += batchCounts[b];
  }

  // Cap to instance buffer capacity
  if (totalInstances > renderer.maxInstances) {
    // Truncate: drop trailing batches until we fit
    while (batchCount > 0 && batchOffsetsBytes[batchCount - 1] / renderer.bytesPerInstance + batchCounts[batchCount - 1] > renderer.maxInstances) {
      batchCount--;
    }
    totalInstances = batchCount > 0
      ? batchOffsetsBytes[batchCount - 1] / renderer.bytesPerInstance + batchCounts[batchCount - 1]
      : 0;
  }

  // Pass 2: fill instance data
  const data = renderer.instanceData;
  const lx = layout.x, ly = layout.y, lw = layout.w, lh = layout.h;
  for (let v = 0; v < visibleCount; v++) {
    const b = visibleBatch[v];
    if (b < 0 || b >= batchCount) continue;
    const i = vStart + v;
    const levelIdx = visibleLevelIdx[v];
    const slot = batchWriteCursor[b]++;
    const o = slot * 8;

    data[o]     = lx[i] * dpr;
    data[o + 1] = ly[i] * dpr;
    data[o + 2] = lw[i] * dpr;
    data[o + 3] = lh[i] * dpr;

    const invW = batchInvAtlasW[b];
    const invH = batchInvAtlasH[b];
    data[o + 4] = imageMap.getX(i, levelIdx) * invW;
    data[o + 5] = imageMap.getY(i, levelIdx) * invH;
    data[o + 6] = imageMap.getW(i, levelIdx) * invW;
    data[o + 7] = imageMap.getH(i, levelIdx) * invH;
  }

  // Clear strong bitmap refs so they can be GC'd if evicted from cache.
  for (let b = 0; b < batchCount; b++) batchBitmaps[b] = null;

  renderer.renderBatches(pixelScrollTop, totalInstances, batchTextures, batchCounts, batchOffsetsBytes, batchCount);
}

// ─── Start ───────────────────────────────────────────────────────────────────
init();
