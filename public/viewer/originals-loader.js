/**
 * originals-loader.js — lazy-loaded per-image metadata for the lightbox.
 *
 * `_originals.bin` is fetched once (the first time the user clicks an
 * image), parsed as zero-copy typed-array views, and queried by imageId
 * to construct the full-resolution display + download URL.
 *
 * Binary format documented in src/builder/originals.ts.
 */

const HEADER_BYTES = 12;

export class OriginalsLoader {
  #url = "";
  #loaded = false;
  #loadingPromise = null;
  #buffer = null;
  #dv = null;
  #imageCount = 0;
  #dataOffset = 0;
  #indexView = null;
  #decoder = new TextDecoder();

  constructor(url) { this.#url = url; }

  load() {
    if (this.#loaded) return Promise.resolve();
    if (this.#loadingPromise) return this.#loadingPromise;
    this.#loadingPromise = (async () => {
      const resp = await fetch(this.#url);
      if (!resp.ok) throw new Error(`_originals.bin HTTP ${resp.status}`);
      this.#buffer = await resp.arrayBuffer();
      this.#dv = new DataView(this.#buffer);

      // Verify magic "ORIG"
      if (
        this.#dv.getUint8(0) !== 0x4f ||
        this.#dv.getUint8(1) !== 0x52 ||
        this.#dv.getUint8(2) !== 0x49 ||
        this.#dv.getUint8(3) !== 0x47
      ) {
        throw new Error("_originals.bin: bad magic");
      }
      this.#imageCount = this.#dv.getUint32(4, true);
      this.#dataOffset = this.#dv.getUint32(8, true);
      this.#indexView = new Uint32Array(this.#buffer, HEADER_BYTES, this.#imageCount);
      this.#loaded = true;
    })();
    return this.#loadingPromise;
  }

  /**
   * Returns { ext, hash, sizeBytes, filename } or null.
   */
  get(imageId) {
    if (!this.#loaded || imageId < 0 || imageId >= this.#imageCount) return null;
    const abs = this.#dataOffset + this.#indexView[imageId];

    let hash = "";
    for (let j = 0; j < 8; j++) {
      hash += this.#dv.getUint8(abs + j).toString(16).padStart(2, "0");
    }
    const sizeBytes = this.#dv.getUint32(abs + 8, true);
    const extLen = this.#dv.getUint8(abs + 12);
    const ext = this.#decoder.decode(new Uint8Array(this.#buffer, abs + 13, extLen));
    const nameOff = abs + 13 + extLen;
    const nameLen = this.#dv.getUint16(nameOff, true);
    const filename = this.#decoder.decode(new Uint8Array(this.#buffer, nameOff + 2, nameLen));

    return { ext, hash, sizeBytes, filename };
  }
}
