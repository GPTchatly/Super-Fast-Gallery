/**
 * atlas-decoder-worker.js — off-main-thread atlas fetch + AVIF decode.
 *
 * AVIF decode for a 2048² atlas runs 40–120 ms on mid-tier phones, which
 * causes dropped frames during scroll if done on the main thread.
 * The worker performs the fetch + createImageBitmap, then transfers the
 * resulting ImageBitmap back as a Transferable (zero-copy hand-off).
 */

self.onmessage = async (e) => {
  const { url, key } = e.data;
  try {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const blob = await resp.blob();
    const bitmap = await createImageBitmap(blob);
    self.postMessage({ key, bitmap, ok: true }, [bitmap]);
  } catch (err) {
    self.postMessage({ key, ok: false, error: String(err && err.message ? err.message : err) });
  }
};
