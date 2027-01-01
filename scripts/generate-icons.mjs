#!/usr/bin/env node
/**
 * Regenerates public/icons/icon{16,32,48,128}.png from the same geometry as
 * public/icons/icon.svg: a rounded indigo-to-purple tile with the white
 * sparkle mark. No image tooling or native dependency is needed - the artwork
 * is rasterised with supersampling and encoded as PNG via node:zlib.
 *
 * Usage: npm run icons
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outputDir = join(root, 'public', 'icons');
const SIZES = [16, 32, 48, 128];
const SUPERSAMPLE = 8;
const VIEW = 128;
const RADIUS = 24;
const GRADIENT_START = [102, 126, 234]; // #667eea
const GRADIENT_END = [118, 75, 162]; // #764ba2
const WHITE = [255, 255, 255];

// Polygon coordinates copied from public/icons/icon.svg (viewBox 0 0 128 128).
const MAIN_STAR = [
  [64, 20], [72, 52], [104, 60], [72, 68],
  [64, 100], [56, 68], [24, 60], [56, 52],
];
const SMALL_STARS = [
  {
    opacity: 0.8,
    points: [[92, 32], [94, 40], [102, 42], [94, 44], [92, 52], [90, 44], [82, 42], [90, 40]],
  },
  {
    opacity: 0.8,
    points: [[36, 76], [38, 84], [46, 86], [38, 88], [36, 96], [34, 88], [26, 86], [34, 84]],
  },
];

const clamp01 = (value) => (value < 0 ? 0 : value > 1 ? 1 : value);

function mix(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

function insideRoundedRect(x, y) {
  if (x < 0 || y < 0 || x > VIEW || y > VIEW) return false;
  const dx = Math.max(RADIUS - x, x - (VIEW - RADIUS), 0);
  const dy = Math.max(RADIUS - y, y - (VIEW - RADIUS), 0);
  return dx * dx + dy * dy <= RADIUS * RADIUS;
}

function insidePolygon(x, y, points) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i];
    const [xj, yj] = points[j];
    const crosses = yi > y !== yj > y;
    if (crosses && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Returns the RGB colour at a viewBox coordinate, or null outside the tile. */
function sampleColor(x, y) {
  if (!insideRoundedRect(x, y)) return null;
  // SVG linear gradient from (0,0) to (100%,100%).
  let color = mix(GRADIENT_START, GRADIENT_END, clamp01((x + y) / (2 * VIEW)));
  for (const star of SMALL_STARS) {
    if (insidePolygon(x, y, star.points)) color = mix(color, WHITE, star.opacity);
  }
  if (insidePolygon(x, y, MAIN_STAR)) color = WHITE;
  return color;
}

function renderIcon(size) {
  const large = size * SUPERSAMPLE;
  const raw = Buffer.alloc(large * large * 4);
  const unit = VIEW / large;

  for (let py = 0; py < large; py += 1) {
    for (let px = 0; px < large; px += 1) {
      const color = sampleColor((px + 0.5) * unit, (py + 0.5) * unit);
      if (!color) continue;
      const index = (py * large + px) * 4;
      raw[index] = color[0];
      raw[index + 1] = color[1];
      raw[index + 2] = color[2];
      raw[index + 3] = 255;
    }
  }

  const rgba = Buffer.alloc(size * size * 4);
  const samples = SUPERSAMPLE * SUPERSAMPLE;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let covered = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          const index = ((y * SUPERSAMPLE + sy) * large + x * SUPERSAMPLE + sx) * 4;
          if (raw[index + 3] === 0) continue;
          r += raw[index];
          g += raw[index + 1];
          b += raw[index + 2];
          covered += 1;
        }
      }
      const target = (y * size + x) * 4;
      if (covered > 0) {
        rgba[target] = Math.round(r / covered);
        rgba[target + 1] = Math.round(g / covered);
        rgba[target + 2] = Math.round(b / covered);
      }
      rgba[target + 3] = Math.round((covered / samples) * 255);
    }
  }
  return rgba;
}

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const name = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])), 0);
  return Buffer.concat([length, name, data, crc]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const scanlines = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    scanlines[y * (stride + 1)] = 0; // filter type: None
    rgba.copy(scanlines, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(scanlines, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync(outputDir, { recursive: true });
for (const size of SIZES) {
  const png = encodePng(size, size, renderIcon(size));
  writeFileSync(join(outputDir, `icon${size}.png`), png);
  console.log(`icon${size}.png  ${size}x${size}  ${(png.length / 1024).toFixed(1)} KB`);
}
console.log(`Generated ${SIZES.length} PNG icons in ${outputDir}`);
