/**
 * LODSelector — picks the smallest LOD whose thumbnail height
 * is >= the physical pixel height of the displayed thumbnail.
 *
 * Memoizes the sorted level array so we don't allocate every frame.
 */

let _cachedLevels = null;
let _cachedSorted = null;

export function selectLod(levels, cssHeight, dpr = 1) {
  if (levels !== _cachedLevels) {
    _cachedLevels = levels;
    _cachedSorted = levels.slice().sort((a, b) => a.thumbnailHeight - b.thumbnailHeight);
  }
  const target = cssHeight * dpr;
  for (let i = 0; i < _cachedSorted.length; i++) {
    if (_cachedSorted[i].thumbnailHeight >= target) return _cachedSorted[i];
  }
  return _cachedSorted[_cachedSorted.length - 1];
}
