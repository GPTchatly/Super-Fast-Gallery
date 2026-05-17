// ─── Shared types used by both the builder and the client ─────────────────────

export type AtlasLevel = {
  id: string;              // e.g. "h50", "h100"
  thumbnailHeight: number; // target height in px
  filePattern: string;     // e.g. "sprite-h100-{atlasIndex}.avif"
  atlasCount: number;
  atlasWidth: number;
  atlasHeight: number;
};

export type GalleryManifest = {
  schemaVersion: number;
  galleryId: string;
  title: string;
  generatedAt: string;
  /** sha1(imagemap)[0..12] — cache-bust token threaded into asset URLs as ?v= */
  buildId: string;
  imageCount: number;
  defaultSort: string;
  atlas: {
    format: "avif" | "webp" | "jpg";
    basePath: string;       // relative URL, e.g. "gg/"
    levels: AtlasLevel[];
  };
  binaryMaps: {
    imageMap: string;        // filename, e.g. "_imagemap.bin"
    /** Little-endian layout per image per LOD level (see docs). */
    imageMapEncoding: string;
  };
  fullImage: {
    pathPattern: string;     // e.g. "images/{imageId}.avif"
  };
  /** Present when build was run with originals enabled. */
  originals?: {
    basePath: string;        // e.g. "originals/"
    pathPattern: string;     // e.g. "{imageId}.{ext}"
    metadata: string;        // filename, e.g. "_originals.bin"
  };
  ui: {
    minThumbHeight: number;
    maxThumbHeight: number;
    defaultThumbHeight: number;
    spacing: number;
  };
};

// ─── Binary imagemap layout ────────────────────────────────────────────────────
//
// The binary imagemap stores one HEADER row, followed by N × L data rows where
// N = imageCount and L = number of LOD levels.
//
// HEADER  (8 bytes)
//   imageCount : Uint32  (4 bytes)
//   levelCount : Uint32  (4 bytes)
//
// Per IMAGE row (repeated imageCount times):
//   imageId       : Uint32  (4 bytes)
//   originalWidth : Uint16  (2 bytes)
//   originalHeight: Uint16  (2 bytes)
//
//   then, repeated levelCount times (per LOD, same order as manifest levels[]):
//     atlasIndex : Uint16  (2 bytes)
//     x          : Uint16  (2 bytes)
//     y          : Uint16  (2 bytes)
//     w          : Uint16  (2 bytes)
//     h          : Uint16  (2 bytes)
//
// So per-image size = 8 + levelCount * 10 bytes
// For 2 levels, per-image = 28 bytes.
// For 100,000 images × 2 levels → 2.8 MB (matches the ~1.24 MB real figure for a single-level subset)

export const BINARY_HEADER_BYTES = 8;
export const BINARY_IMAGE_FIXED_BYTES = 8;   // imageId(4) + w(2) + h(2)
export const BINARY_LOD_BYTES = 10;           // atlasIndex(2) + x(2) + y(2) + w(2) + h(2)

export type ImageRecord = {
  imageId: number;
  originalWidth: number;
  originalHeight: number;
  /** One entry per LOD level, same order as manifest.atlas.levels */
  lods: Array<{
    atlasIndex: number;
    x: number;
    y: number;
    w: number;
    h: number;
  }>;
};
