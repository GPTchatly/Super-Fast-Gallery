/**
 * AtlasCache — loads, decodes, and caches AVIF sprite atlas bitmaps.
 *
 * Tier-2 additions:
 *   - Adaptive capacity sized to navigator.deviceMemory + mobile detection
 *   - Pinning: an entire LOD level can be pinned in cache (used to keep the
 *     master/h50 atlases resident for progressive-LOD fallback rendering)
 *   - Scroll-aware get(): caller can request "no triggerLoad" during fling
 *     scrolls to avoid wasting decode budget on atlases that will be off-screen
 *     before they finish loading
 *
 * Decoding runs in a Worker pool; bitmaps are transferred zero-copy back to
 * the main thread.
 */

const WORKER_COUNT = 3;

function computeAdaptiveCap() {
  const mem = (typeof navigator !== "undefined" && navigator.deviceMemory) || 4;
  const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
  const isMobile = /Mobi|Android|iPhone|iPad|iPod/i.test(ua);
  // RGB8 + mipmaps = ~16 MB per 2048² atlas in VRAM.
  // Budget mobile to ~128 MB (8 atlases) and desktop to up to ~640 MB (40).
  if (isMobile) return Math.max(4, Math.min(8, Math.floor(mem * 1.5)));
  return Math.min(40, Math.max(12, mem * 4));
}

export class AtlasCache {
  #cache = new Map();           // key → { bitmap, lastUsedFrame, pinned }
  #pending = new Map();         // key → { frame }
  #pinnedKeys = new Set();      // keys that should be marked pinned on load
  #basePath = "";
  #manifest = null;
  #maxCached = 20;
  #onEvict = null;
  #workers = null;
  #workerRR = 0;
  #cacheBustSuffix = "";        // "?v={buildId}" appended to every atlas URL

  init(basePath, manifest, onEvict = null, opts = {}) {
    this.#basePath = basePath;
    this.#manifest = manifest;
    this.#onEvict = onEvict;
    this.#maxCached = typeof opts.maxCached === "number" ? opts.maxCached : computeAdaptiveCap();
    this.#cacheBustSuffix = opts.cacheBust ? `?v=${opts.cacheBust}` : "";
    console.log(`[atlas-cache] maxCached=${this.#maxCached}`);
    this.#initWorkers();
  }

  #initWorkers() {
    if (typeof Worker === "undefined") return;
    try {
      const workerUrl = new URL("./atlas-decoder-worker.js", import.meta.url);
      const workers = [];
      for (let i = 0; i < WORKER_COUNT; i++) {
        const w = new Worker(workerUrl, { type: "module" });
        w.onmessage = (ev) => this.#onWorkerMessage(ev.data);
        w.onerror = (err) => console.warn("[atlas-cache] worker error:", err.message);
        workers.push(w);
      }
      this.#workers = workers;
    } catch (err) {
      console.warn("[atlas-cache] worker init failed, falling back to main-thread decode:", err);
      this.#workers = null;
    }
  }

  /**
   * @param {string} levelId
   * @param {number} atlasIndex
   * @param {number} frame
   * @param {boolean} triggerLoad   when false, behaves as peek-and-touch:
   *                                returns the bitmap if cached, updates its
   *                                LRU frame, but does not start a network load.
   *                                Used during fast scrolls.
   */
  get(levelId, atlasIndex, frame, triggerLoad = true) {
    const key = levelId + ":" + atlasIndex;
    const entry = this.#cache.get(key);
    if (entry !== undefined) {
      entry.lastUsedFrame = frame;
      return entry.bitmap;
    }
    const pending = this.#pending.get(key);
    if (pending !== undefined) {
      pending.frame = frame;
      return null;
    }
    if (triggerLoad) this.#startLoad(levelId, atlasIndex, key, frame);
    return null;
  }

  /**
   * Force-load every atlas of `levelId` and keep them pinned (non-evictable).
   * Use for the smallest LOD as a universal progressive-render fallback.
   */
  pinLevel(levelId) {
    const level = this.#manifest.atlas.levels.find((l) => l.id === levelId);
    if (!level) return;
    for (let a = 0; a < level.atlasCount; a++) {
      const key = levelId + ":" + a;
      this.#pinnedKeys.add(key);
      // Promote any already-loaded entry to pinned now.
      const existing = this.#cache.get(key);
      if (existing) { existing.pinned = true; continue; }
      if (this.#pending.has(key)) continue;
      this.#startLoad(levelId, a, key, 0);
    }
  }

  #startLoad(levelId, atlasIndex, key, frame) {
    const level = this.#manifest.atlas.levels.find((l) => l.id === levelId);
    if (!level) return;
    const filename = level.filePattern.replace("{atlasIndex}", String(atlasIndex));
    const url = this.#basePath + filename + this.#cacheBustSuffix;
    this.#pending.set(key, { frame });
    if (this.#workers) {
      const w = this.#workers[this.#workerRR];
      this.#workerRR = (this.#workerRR + 1) % this.#workers.length;
      w.postMessage({ url, key });
    } else {
      this.#loadMainThread(url, key);
    }
  }

  async #loadMainThread(url, key) {
    try {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      const bitmap = await createImageBitmap(blob);
      this.#onLoaded(key, bitmap);
    } catch (err) {
      console.warn("[atlas-cache] load failed " + key + ":", err.message);
      this.#pending.delete(key);
    }
  }

  #onWorkerMessage(data) {
    const { key, bitmap, ok, error } = data;
    if (!ok) {
      console.warn("[atlas-cache] decode failed " + key + ": " + error);
      this.#pending.delete(key);
      return;
    }
    this.#onLoaded(key, bitmap);
  }

  #onLoaded(key, bitmap) {
    const pending = this.#pending.get(key);
    this.#pending.delete(key);
    const lastUsedFrame = pending ? pending.frame : 0;
    const pinned = this.#pinnedKeys.has(key);
    this.#evictIfNeeded();
    this.#cache.set(key, { bitmap, lastUsedFrame, pinned });
  }

  #evictIfNeeded() {
    if (this.#cache.size < this.#maxCached) return;
    let oldestKey = null;
    let oldestFrame = Infinity;
    for (const [k, entry] of this.#cache) {
      if (entry.pinned) continue;                  // pinned atlases are immortal
      if (entry.lastUsedFrame < oldestFrame) {
        oldestFrame = entry.lastUsedFrame;
        oldestKey = k;
      }
    }
    if (oldestKey === null) return;                // cache is entirely pinned
    const entry = this.#cache.get(oldestKey);
    if (this.#onEvict) this.#onEvict(entry.bitmap);
    entry.bitmap.close?.();
    this.#cache.delete(oldestKey);
  }

  dispose() {
    for (const { bitmap } of this.#cache.values()) bitmap.close?.();
    this.#cache.clear();
    this.#pending.clear();
    this.#pinnedKeys.clear();
    if (this.#workers) {
      for (const w of this.#workers) w.terminate();
      this.#workers = null;
    }
  }
}
