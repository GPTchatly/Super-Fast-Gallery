/**
 * Shelf-packing algorithm for sprite atlas generation.
 *
 * A "shelf" is a horizontal strip of a fixed height. Items (sprites) are placed
 * left-to-right on a shelf until no more fit, then a new shelf is created.
 * When the atlas is full, a new atlas file starts.
 *
 * This is ideal for photo thumbnail atlases because all items in a given LOD
 * level share the same height, making placement perfectly dense.
 */

export type PackRect = {
  imageId: number;
  w: number;
  h: number;
};

export type PlacedRect = PackRect & {
  atlasIndex: number;
  x: number;
  y: number;
};

export type PackerConfig = {
  atlasWidth: number;
  atlasHeight: number;
  padding: number;   // px gap between sprites to prevent texture bleeding
};

const DEFAULT_CONFIG: PackerConfig = {
  atlasWidth: 2048,
  atlasHeight: 2048,
  padding: 1,
};

export function shelfPack(
  rects: PackRect[],
  config: Partial<PackerConfig> = {}
): PlacedRect[] {
  const { atlasWidth, atlasHeight, padding } = { ...DEFAULT_CONFIG, ...config };
  const placed: PlacedRect[] = [];

  let atlasIndex = 0;
  let cursorX = 0;
  let cursorY = 0;
  let shelfHeight = 0; // height of the current shelf

  for (const rect of rects) {
    const itemW = rect.w + padding;
    const itemH = rect.h + padding;

    // If wider than the entire atlas, skip (shouldn't happen with photos)
    if (rect.w > atlasWidth) {
      console.warn(`[packer] Image ${rect.imageId} w=${rect.w} exceeds atlasWidth=${atlasWidth}, skipping`);
      continue;
    }

    // Does the item fit on the current shelf?
    if (cursorX + itemW > atlasWidth) {
      // Move to next shelf
      cursorY += shelfHeight;
      cursorX = 0;
      shelfHeight = 0;
    }

    // Does the item fit in the current atlas vertically?
    if (cursorY + itemH > atlasHeight) {
      // Start a new atlas
      atlasIndex++;
      cursorX = 0;
      cursorY = 0;
      shelfHeight = 0;
    }

    placed.push({
      ...rect,
      atlasIndex,
      x: cursorX,
      y: cursorY,
    });

    cursorX += itemW;
    shelfHeight = Math.max(shelfHeight, itemH);
  }

  return placed;
}

/** Returns the total number of distinct atlas indices used */
export function countAtlases(placed: PlacedRect[]): number {
  if (placed.length === 0) return 0;
  return Math.max(...placed.map((p) => p.atlasIndex)) + 1;
}
