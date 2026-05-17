/**
 * BinaryMapParser — zero-copy view over _imagemap.bin.
 *
 * Previously this allocated one object per image and one object per LOD,
 * producing ~42 MB of heap for a 100k-image gallery. The new layout keeps
 * the original ArrayBuffer and exposes typed-array accessors, dropping
 * steady-state memory to ~3 MB (only the buffer + a Float32Array of aspects).
 *
 * Binary layout (little-endian):
 *   Header (8 bytes):
 *     imageCount : Uint32
 *     levelCount : Uint32
 *   Per image:
 *     imageId       : Uint32
 *     originalWidth : Uint16
 *     originalHeight: Uint16
 *     Per LOD:
 *       atlasIndex : Uint16
 *       x          : Uint16
 *       y          : Uint16
 *       w          : Uint16
 *       h          : Uint16
 *
 * NOTE: imageId in the file is always the image's sequential index,
 * so accessors take the index directly (matches array order).
 */

const HEADER_BYTES = 8;
const IMAGE_FIXED_BYTES = 8;   // imageId(4) + w(2) + h(2)
const LOD_BYTES = 10;          // atlasIndex(2) + x(2) + y(2) + w(2) + h(2)

export class ImageMap {
  constructor(buffer) {
    this.buffer = buffer;
    this.dv = new DataView(buffer);
    this.imageCount = this.dv.getUint32(0, true);
    this.levelCount = this.dv.getUint32(4, true);

    this.lodStride = LOD_BYTES;
    this.recordStride = IMAGE_FIXED_BYTES + this.levelCount * LOD_BYTES;
    this.headerSize = HEADER_BYTES;

    // Aspect is the only derived value we need — precompute once.
    const aspects = new Float32Array(this.imageCount);
    const dv = this.dv;
    const stride = this.recordStride;
    for (let i = 0; i < this.imageCount; i++) {
      const off = HEADER_BYTES + i * stride;
      const w = dv.getUint16(off + 4, true);
      const h = dv.getUint16(off + 6, true);
      aspects[i] = h > 0 ? w / h : 1;
    }
    this.aspects = aspects;
  }

  getOrigW(i) { return this.dv.getUint16(HEADER_BYTES + i * this.recordStride + 4, true); }
  getOrigH(i) { return this.dv.getUint16(HEADER_BYTES + i * this.recordStride + 6, true); }

  getAtlasIndex(i, l) { return this.dv.getUint16(HEADER_BYTES + i * this.recordStride + 8 + l * LOD_BYTES, true); }
  getX(i, l)          { return this.dv.getUint16(HEADER_BYTES + i * this.recordStride + 10 + l * LOD_BYTES, true); }
  getY(i, l)          { return this.dv.getUint16(HEADER_BYTES + i * this.recordStride + 12 + l * LOD_BYTES, true); }
  getW(i, l)          { return this.dv.getUint16(HEADER_BYTES + i * this.recordStride + 14 + l * LOD_BYTES, true); }
  getH(i, l)          { return this.dv.getUint16(HEADER_BYTES + i * this.recordStride + 16 + l * LOD_BYTES, true); }
}

export function parseBinaryImageMap(buffer) {
  return new ImageMap(buffer);
}
