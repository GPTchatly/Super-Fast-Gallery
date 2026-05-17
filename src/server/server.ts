/**
 * server.ts — Production-ready static server for Gallery.
 *
 * Suitable for self-hosting behind a reverse proxy (nginx, Caddy, etc.).
 * For Vercel / CloudFlare Pages, this file is not used — the CDN serves
 * public/ directly with the headers defined in vercel.json / _headers.
 *
 * Usage:
 *   NODE_ENV=production PORT=3000 node --experimental-strip-types src/server/server.ts
 */

import express from "express";
import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT      = path.resolve(__dirname, "../../");
const PUBLIC    = path.join(ROOT, "public");
const PORT      = parseInt(process.env.PORT ?? "3000", 10);
const IS_PROD   = process.env.NODE_ENV === "production";

const app = express();

// Trust the first proxy hop so req.ip / req.protocol reflect the real client
// when running behind nginx, Caddy, Vercel, etc.
app.set("trust proxy", 1);

// ── Security headers ──────────────────────────────────────────────────────────
app.use((_req, res, next) => {
  // Prevent MIME-type sniffing
  res.setHeader("X-Content-Type-Options", "nosniff");
  // Disallow being framed by other origins
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  // Modern replacement for X-XSS-Protection
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  // Only allow the resources this app actually needs
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=()"
  );
  next();
});

// ── Cache-Control headers ─────────────────────────────────────────────────────
const IMMUTABLE        = "public, max-age=31536000, immutable";
const IMMUTABLE_SHARED = "public, max-age=31536000, immutable, s-maxage=31536000";
const SHORT            = "public, max-age=60, must-revalidate";
const NO_CACHE         = "no-cache, no-store, must-revalidate";

app.use((req, res, next) => {
  const url = req.path;
  if (/\/galleries\/[^/]+\/(originals|images)\//.test(url)) {
    // Content-hash busted per-image (originals) or buildId busted (images).
    // Safe to cache at the edge for a full year.
    res.setHeader("Cache-Control", IMMUTABLE_SHARED);
  } else if (/\.(avif|bin)$/.test(url)) {
    res.setHeader("Cache-Control", IMMUTABLE);
  } else if (url.endsWith("_sprite.json")) {
    res.setHeader("Cache-Control", SHORT);
  } else if (url.endsWith(".html")) {
    res.setHeader("Cache-Control", NO_CACHE);
  }
  next();
});

// ── Static file serving ───────────────────────────────────────────────────────
const staticOpts: Parameters<typeof express.static>[1] = {
  etag: true,
  lastModified: true,
  // Don't redirect `foo` → `foo/` for directories — we handle that explicitly.
  redirect: false,
};

app.use("/viewer",    express.static(path.join(PUBLIC, "viewer"),    staticOpts));
app.use("/galleries", express.static(path.join(PUBLIC, "galleries"), staticOpts));

// Redirect bare gallery path to trailing slash so relative asset URLs resolve.
app.get("/galleries/:id", (req, res) => {
  res.redirect(301, `/galleries/${req.params.id}/`);
});

// ── Gallery index ─────────────────────────────────────────────────────────────
app.get("/", async (_req, res) => {
  const galleriesDir = path.join(PUBLIC, "galleries");
  let galleries: string[] = [];
  try {
    const entries = await fs.readdir(galleriesDir, { withFileTypes: true });
    galleries = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    // galleries dir doesn't exist yet
  }

  const links = galleries
    .map((g) => `<li><a href="/galleries/${g}/">${g}</a></li>`)
    .join("\n");

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", NO_CACHE);
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Gallery — Workspace</title>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;800&family=Outfit:wght@500;700;900&display=swap" rel="stylesheet">
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0; padding: 0; min-height: 100vh;
      font-family: 'Inter', sans-serif;
      background: radial-gradient(circle at top, #1a1a2e 0%, #0f0f16 100%);
      color: #f1f1f1;
      display: flex; flex-direction: column; align-items: center;
    }
    header {
      width: 100%; padding: 4rem 2rem;
      text-align: center; background: rgba(255, 255, 255, 0.02);
      border-bottom: 1px solid rgba(255, 255, 255, 0.05);
      backdrop-filter: blur(10px);
    }
    h1 {
      font-family: 'Outfit', sans-serif;
      font-size: 3.5rem; font-weight: 900; margin: 0;
      background: linear-gradient(135deg, #00f2fe 0%, #4facfe 100%);
      -webkit-background-clip: text; -webkit-text-fill-color: transparent;
      letter-spacing: -1px;
    }
    p.subtitle { font-size: 1.2rem; color: #a0a0b0; margin-top: 1rem; }
    main { width: 100%; max-width: 900px; padding: 4rem 2rem; }
    ul {
      list-style: none; padding: 0; margin: 0;
      display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
      gap: 1.5rem;
    }
    li a {
      display: block; padding: 2rem;
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid rgba(255, 255, 255, 0.05);
      border-radius: 16px;
      text-decoration: none; color: #fff;
      font-size: 1.4rem; font-family: 'Outfit', sans-serif; font-weight: 700;
      transition: all 0.3s cubic-bezier(0.25, 0.8, 0.25, 1);
      position: relative; overflow: hidden;
    }
    li a::before {
      content: ''; position: absolute; inset: 0;
      background: linear-gradient(45deg, rgba(79,172,254,0.1), rgba(0,242,254,0.1));
      opacity: 0; transition: opacity 0.3s ease;
    }
    li a:hover {
      transform: translateY(-5px) scale(1.02);
      border-color: rgba(79, 172, 254, 0.5);
      box-shadow: 0 15px 30px rgba(0,0,0,0.4), 0 0 20px rgba(79,172,254,0.2);
    }
    li a:hover::before { opacity: 1; }
    .empty-state {
      text-align: center; padding: 4rem;
      background: rgba(255, 255, 255, 0.02);
      border: 1px dashed rgba(255, 255, 255, 0.1);
      border-radius: 20px; color: #888;
    }
    .empty-state code {
      display: inline-block; padding: 0.5rem 1rem;
      background: rgba(0,0,0,0.5); border-radius: 8px;
      margin-top: 1rem; color: #4facfe; font-family: monospace;
    }
  </style>
</head>
<body>
  <header>
    <h1>Gallery</h1>
    <p class="subtitle">High-Performance WebGL Sprite Renderer</p>
  </header>
  <main>
    ${galleries.length
      ? `<ul>${links}</ul>`
      : `<div class="empty-state">
          <h2>No galleries built yet</h2>
          <p>Generate synthetic images and build your first gallery:</p>
          <code>npm run seed &amp;&amp; npm run build</code>
         </div>`}
  </main>
</body>
</html>`);
});

// ── 404 ───────────────────────────────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).setHeader("Content-Type", "text/plain").send("Not found");
});

// ── Error handler ─────────────────────────────────────────────────────────────
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (IS_PROD) {
    console.error("[server] error:", err.message);
    res.status(500).setHeader("Content-Type", "text/plain").send("Internal server error");
  } else {
    console.error(err);
    res.status(500).setHeader("Content-Type", "text/plain").send(err.stack ?? err.message);
  }
});

// ── Start + graceful shutdown ─────────────────────────────────────────────────
const server = app.listen(PORT, () => {
  console.log(`[server] listening on http://localhost:${PORT} (${IS_PROD ? "production" : "development"})`);
});

function shutdown(signal: string) {
  console.log(`[server] ${signal} received, shutting down…`);
  server.close(() => {
    console.log("[server] closed");
    process.exit(0);
  });
  // Force-exit if connections don't drain within 10 s
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT",  () => shutdown("SIGINT"));
