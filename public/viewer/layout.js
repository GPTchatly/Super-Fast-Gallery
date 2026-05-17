/**
 * JustifiedLayout — Structure-of-Arrays implementation.
 *
 * Previously returned an array of {imageId, x, y, w, h} objects (~10 MB
 * for 100k images). Now returns four parallel typed arrays (~1 MB),
 * with imageId being the implicit index (layout preserves image order).
 */

/**
 * @param {number} imageCount
 * @param {Float32Array} aspects   length === imageCount, aspect ratios
 * @param {{containerWidth:number,targetRowHeight:number,spacing:number,allowIncompleteLastRow:boolean}} config
 * @returns {{x:Uint16Array,y:Uint32Array,w:Uint16Array,h:Uint16Array,count:number,totalHeight:number}}
 */
export function computeJustifiedLayout(imageCount, aspects, config) {
  const { containerWidth, targetRowHeight, spacing, allowIncompleteLastRow } = config;

  const x = new Uint16Array(imageCount);
  const y = new Uint32Array(imageCount);
  const w = new Uint16Array(imageCount);
  const h = new Uint16Array(imageCount);

  let rowStart = 0;
  let rowNaturalW = 0;       // sum of (aspect * targetRowHeight) for current row
  let cursorY = 0;

  function flushRow(endIdx, isLastRow) {
    const n = endIdx - rowStart;
    if (n === 0) return;
    const gaps = (n - 1) * spacing;

    let rowH;
    if (isLastRow && allowIncompleteLastRow) {
      rowH = targetRowHeight;
    } else {
      const scale = (containerWidth - gaps) / rowNaturalW;
      rowH = Math.max(1, Math.round(targetRowHeight * scale));
    }

    let cursorX = 0;
    let widthSum = 0;
    for (let i = rowStart; i < endIdx; i++) {
      const sw = Math.max(1, Math.round(aspects[i] * rowH));
      x[i] = cursorX;
      y[i] = cursorY;
      w[i] = sw;
      h[i] = rowH;
      cursorX += sw + spacing;
      widthSum += sw;
    }

    if (!(isLastRow && allowIncompleteLastRow)) {
      const diff = containerWidth - (widthSum + gaps);
      if (diff !== 0) {
        const last = endIdx - 1;
        w[last] = Math.max(1, w[last] + diff);
      }
    }

    cursorY += rowH + spacing;
    rowStart = endIdx;
    rowNaturalW = 0;
  }

  for (let i = 0; i < imageCount; i++) {
    const natW = aspects[i] * targetRowHeight;
    const addGap = rowNaturalW > 0 ? spacing : 0;
    if (rowNaturalW + addGap + natW > containerWidth && rowStart < i) {
      flushRow(i, false);
    }
    rowNaturalW += (rowNaturalW > 0 ? spacing : 0) + natW;
  }
  if (rowStart < imageCount) flushRow(imageCount, true);

  return { x, y, w, h, count: imageCount, totalHeight: cursorY };
}

/**
 * Binary search: first index whose (y + h) >= scrollTop.
 */
export function findFirstVisible(y, h, scrollTop, n) {
  if (n === 0) return 0;
  let lo = 0, hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (y[mid] + h[mid] < scrollTop) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Returns [start, end) of indices visible in [scrollTop, scrollBottom].
 * Linear walk after the binary search; visible count is bounded by viewport.
 */
export function findVisibleRange(y, h, scrollTop, scrollBottom, n) {
  if (n === 0) return [0, 0];
  const start = findFirstVisible(y, h, scrollTop, n);
  let end = start;
  while (end < n && y[end] <= scrollBottom) end++;
  return [start, end];
}
