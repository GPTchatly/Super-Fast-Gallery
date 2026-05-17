/**
 * Lightbox — two-stage image viewer with download.
 *
 * open({ previewUrl, loadOriginal }):
 *   - shows previewUrl immediately (the 1920px JPEG, fast first paint)
 *   - awaits loadOriginal() which returns { url, filename, sizeBytes } from
 *     the lazily-fetched _originals.bin
 *   - once known, populates filename / size / download anchor, and begins
 *     loading the original in a hidden <img>; on load, fades preview out,
 *     original in
 *   - on original onerror (HEIC/TIFF/etc unsupported by this browser),
 *     keeps preview shown and surfaces a "format not displayable, download
 *     to view" banner
 */

function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
  return (n / 1024 / 1024 / 1024).toFixed(2) + " GB";
}

export class Lightbox {
  constructor() {
    this.overlay = document.createElement("div");
    this.overlay.className = "gallery-lightbox";
    this.overlay.style.cssText = `
      position: fixed; inset: 0; background: rgba(0,0,0,0.92);
      display: none; align-items: center; justify-content: center;
      z-index: 1000; opacity: 0; transition: opacity 0.25s ease;
      backdrop-filter: blur(6px);
    `;

    // Top bar
    const topbar = document.createElement("div");
    topbar.style.cssText = `
      position: absolute; top: 0; left: 0; right: 0;
      display: flex; justify-content: space-between; align-items: center;
      padding: 14px 22px; color: #fff;
      background: linear-gradient(to bottom, rgba(0,0,0,0.55), transparent);
      pointer-events: none; z-index: 2;
    `;
    const meta = document.createElement("div");
    meta.style.cssText = `font-family: system-ui, sans-serif; line-height: 1.3;`;
    this.filenameEl = document.createElement("div");
    this.filenameEl.style.cssText = `font-weight: 600; font-size: 14px; opacity: 0.95;`;
    this.sizeEl = document.createElement("div");
    this.sizeEl.style.cssText = `font-size: 12px; opacity: 0.65;`;
    meta.appendChild(this.filenameEl);
    meta.appendChild(this.sizeEl);

    const actions = document.createElement("div");
    actions.style.cssText = `display: flex; align-items: center; gap: 8px; pointer-events: auto;`;

    this.downloadBtn = document.createElement("a");
    this.downloadBtn.textContent = "↓ Download";
    this.downloadBtn.style.cssText = `
      color: #fff; text-decoration: none;
      padding: 7px 14px; border-radius: 8px;
      background: rgba(255,255,255,0.12); font-size: 13px;
      font-family: system-ui, sans-serif; font-weight: 600;
      transition: background 0.15s ease;
      pointer-events: auto;
    `;
    this.downloadBtn.addEventListener("mouseenter", () => {
      this.downloadBtn.style.background = "rgba(255,255,255,0.22)";
    });
    this.downloadBtn.addEventListener("mouseleave", () => {
      this.downloadBtn.style.background = "rgba(255,255,255,0.12)";
    });
    // Prevent the overlay-click handler from treating this as a dismiss.
    this.downloadBtn.addEventListener("click", (e) => e.stopPropagation());

    const closeBtn = document.createElement("button");
    closeBtn.innerHTML = "×";
    closeBtn.style.cssText = `
      background: none; border: none; color: #fff;
      font-size: 34px; cursor: pointer; padding: 0 8px;
      line-height: 1; opacity: 0.75; transition: opacity 0.15s;
      pointer-events: auto;
    `;
    closeBtn.onmouseover = () => closeBtn.style.opacity = "1";
    closeBtn.onmouseout  = () => closeBtn.style.opacity = "0.75";
    closeBtn.onclick = () => this.close();

    actions.appendChild(this.downloadBtn);
    actions.appendChild(closeBtn);
    topbar.appendChild(meta);
    topbar.appendChild(actions);

    // Stage with stacked preview + full images
    const stage = document.createElement("div");
    stage.style.cssText = `
      position: relative; display: flex; align-items: center;
      justify-content: center; width: 100vw; height: 100vh;
    `;

    const imgStyle = `
      position: absolute; max-width: 92vw; max-height: 88vh;
      object-fit: contain;
      box-shadow: 0 10px 30px rgba(0,0,0,0.5);
      border-radius: 4px;
      transition: opacity 0.25s ease;
    `;
    this.imgPreview = document.createElement("img");
    this.imgPreview.style.cssText = imgStyle;
    this.imgFull = document.createElement("img");
    this.imgFull.style.cssText = imgStyle + "opacity: 0;";
    this.imgFull.decoding = "async";

    this.spinner = document.createElement("div");
    this.spinner.style.cssText = `
      position: absolute; width: 40px; height: 40px;
      border: 4px solid rgba(255,255,255,0.1);
      border-top-color: #fff; border-radius: 50%;
      animation: gallery-spin 1s linear infinite;
      display: none;
    `;

    this.statusEl = document.createElement("div");
    this.statusEl.style.cssText = `
      position: absolute; bottom: 18px; right: 22px;
      color: #fff; opacity: 0.65; font-size: 12px;
      font-family: system-ui, sans-serif; pointer-events: none;
    `;

    stage.appendChild(this.spinner);
    stage.appendChild(this.imgPreview);
    stage.appendChild(this.imgFull);
    stage.appendChild(this.statusEl);

    const style = document.createElement("style");
    style.textContent = `@keyframes gallery-spin { to { transform: rotate(360deg); } }`;
    document.head.appendChild(style);

    this.overlay.appendChild(stage);
    this.overlay.appendChild(topbar);
    document.body.appendChild(this.overlay);

    this.overlay.addEventListener("click", (e) => {
      // Click on backdrop (not on image, not on actions) closes.
      if (e.target === this.overlay || e.target === stage) this.close();
    });

    document.addEventListener("keydown", (e) => {
      if (!this.isOpen) return;
      if (e.key === "Escape") this.close();
      else if (e.key === "d" || e.key === "D") {
        if (this.downloadBtn.href) this.downloadBtn.click();
      }
    });

    this.isOpen = false;
    this._openSeq = 0;
  }

  /**
   * @param {object} opts
   * @param {string} opts.previewUrl          1920px JPEG for instant first paint
   * @param {(() => Promise<{url, filename, sizeBytes} | null>)} [opts.loadOriginal]
   *        Lazy lookup for the full-resolution original. Optional — galleries
   *        built without originals will pass only previewUrl.
   */
  open(opts) {
    const seq = ++this._openSeq;
    this.isOpen = true;
    this.overlay.style.display = "flex";
    void this.overlay.offsetHeight;        // force reflow → transition fires
    this.overlay.style.opacity = "1";

    // Reset UI
    this.filenameEl.textContent = "";
    this.sizeEl.textContent = "";
    this.downloadBtn.removeAttribute("href");
    this.downloadBtn.style.opacity = "0.5";
    this.downloadBtn.style.pointerEvents = "none";
    this.statusEl.textContent = "";

    this.imgPreview.style.opacity = "0";
    this.imgFull.style.opacity = "0";
    this.imgFull.removeAttribute("src");
    this.spinner.style.display = "block";

    // Preview load
    this.imgPreview.onload = () => {
      if (seq !== this._openSeq) return;
      this.spinner.style.display = "none";
      this.imgPreview.style.opacity = "1";
    };
    this.imgPreview.onerror = () => {
      if (seq !== this._openSeq) return;
      this.spinner.style.display = "none";
      this.statusEl.textContent = "Preview failed to load";
    };
    this.imgPreview.src = opts.previewUrl;

    // Original load (if available)
    if (!opts.loadOriginal) return;

    this.statusEl.textContent = "Loading full quality…";
    opts.loadOriginal().then((meta) => {
      if (seq !== this._openSeq) return;
      if (!meta) {
        this.statusEl.textContent = "";
        return;
      }
      this.filenameEl.textContent = meta.filename;
      this.sizeEl.textContent = formatBytes(meta.sizeBytes);
      this.downloadBtn.href = meta.url;
      this.downloadBtn.setAttribute("download", meta.filename);
      this.downloadBtn.style.opacity = "1";
      this.downloadBtn.style.pointerEvents = "auto";

      this.imgFull.onload = () => {
        if (seq !== this._openSeq) return;
        this.imgFull.style.opacity = "1";
        this.imgPreview.style.opacity = "0";
        this.statusEl.textContent = "";
      };
      this.imgFull.onerror = () => {
        if (seq !== this._openSeq) return;
        this.statusEl.textContent = "Format not displayable in browser — download to view";
      };
      this.imgFull.src = meta.url;
    }).catch((err) => {
      if (seq !== this._openSeq) return;
      console.warn("[lightbox] loadOriginal failed:", err);
      this.statusEl.textContent = "";
    });
  }

  close() {
    this.isOpen = false;
    this._openSeq++;                       // invalidates pending callbacks
    this.overlay.style.opacity = "0";
    setTimeout(() => {
      if (this.isOpen) return;
      this.overlay.style.display = "none";
      this.imgPreview.removeAttribute("src");
      this.imgFull.removeAttribute("src");
    }, 250);
  }
}
