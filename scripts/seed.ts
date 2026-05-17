/**
 * seed.ts — Generates synthetic test images for development.
 *
 * Creates N colorful JPEG images in ./photos/ so you can test the
 * full build pipeline without needing real photos.
 *
 * Usage:
 *   node --experimental-strip-types scripts/seed.ts --count 50
 */

import sharp from "sharp";
import path from "node:path";
import fs from "node:fs/promises";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    count:  { type: "string", default: "50" },
    outDir: { type: "string", default: "./photos" },
  },
});

const COUNT  = parseInt(args.count!, 10);
const OUTDIR = path.resolve(args.outDir!);

// A variety of aspect ratios to simulate a real photo library
const ASPECTS = [
  [3, 2], [4, 3], [16, 9], [1, 1], [2, 3], [3, 4], [9, 16],
  [5, 4], [7, 5], [3, 2], [4, 3], [16, 9], [1, 1], [5, 3],
];

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  s /= 100; l /= 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}

async function main() {
  await fs.mkdir(OUTDIR, { recursive: true });
  console.log(`[seed] Generating ${COUNT} images in ${OUTDIR}…`);

  for (let i = 0; i < COUNT; i++) {
    const [aw, ah] = ASPECTS[i % ASPECTS.length];
    const baseH = 600;
    const w = Math.round((aw / ah) * baseH);
    const h = baseH;

    const hue = (i * 37) % 360;
    const [r, g, b] = hslToRgb(hue, 70, 45);

    // Create a gradient-like image with text
    const svgBuf = Buffer.from(`
      <svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stop-color="rgb(${r},${g},${b})"/>
            <stop offset="100%" stop-color="rgb(${Math.round(r*0.4)},${Math.round(g*0.4)},${Math.round(b*0.4)})"/>
          </linearGradient>
        </defs>
        <rect width="${w}" height="${h}" fill="url(#g)"/>
        <text x="${w/2}" y="${h/2}" text-anchor="middle" dominant-baseline="middle"
              font-family="sans-serif" font-size="${Math.round(h * 0.12)}px"
              fill="rgba(255,255,255,0.85)" font-weight="bold">${String(i + 1).padStart(4, '0')}</text>
        <text x="${w/2}" y="${h/2 + h*0.15}" text-anchor="middle" dominant-baseline="middle"
              font-family="sans-serif" font-size="${Math.round(h * 0.06)}px"
              fill="rgba(255,255,255,0.5)">${aw}:${ah}</text>
      </svg>
    `);

    const filename = `photo-${String(i + 1).padStart(5, "0")}.jpg`;
    const outPath = path.join(OUTDIR, filename);

    await sharp(svgBuf)
      .jpeg({ quality: 85 })
      .toFile(outPath);

    if ((i + 1) % 10 === 0 || i + 1 === COUNT) {
      process.stdout.write(`\r[seed] ${i + 1}/${COUNT}   `);
    }
  }

  console.log(`\n[seed] Done. Run: npm run build -- --source ./photos`);
}

main().catch(console.error);
