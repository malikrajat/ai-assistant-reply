#!/usr/bin/env node
/**
 * Packages two release artifacts without any external dependency:
 *
 *   1. release/ai-assistant-reply-<version>.zip
 *      The built extension (dist/ contents, manifest at the zip root). This is
 *      the file to upload to the Chrome Web Store.
 *
 *   2. release/ai-assistant-reply-<version>-store-assets.zip
 *      The store-listing kit: icons, screenshots, promo tiles, listing copy,
 *      privacy policy and a submission checklist.
 *
 * Usage:
 *   npm run zip    # build + verify + package
 *   npm run pack   # package an existing dist/ without rebuilding
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(root, 'dist');
const storeDir = join(root, 'store');
const releaseDir = join(root, 'release');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

function fail(message) {
  console.error(`\n\u274c ${message}\n`);
  process.exit(1);
}

function kb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

// ---------------------------------------------------------------------------
// ZIP writer (PKZIP 2.0, deflate or stored, UTF-8 names)
// ---------------------------------------------------------------------------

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

function dosDateTime(date) {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const time = ((date.getHours() & 31) << 11) | ((date.getMinutes() & 63) << 5) | ((date.getSeconds() >> 1) & 31);
  const day = (((year - 1980) & 127) << 9) | (((date.getMonth() + 1) & 15) << 5) | (date.getDate() & 31);
  return { time, day };
}

function makeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data, mtime } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const checksum = crc32(data);
    const deflated = deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const payload = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;
    const { time, day } = dosDateTime(mtime);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    localParts.push(local, nameBytes, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // made by: Unix, spec 3.0
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30); // extra length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE(0, 38); // external attributes
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + payload.length;
  }

  const centralSize = centralParts.reduce((total, part) => total + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4); // disk number
  end.writeUInt16LE(0, 6); // disk with central directory
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, ...centralParts, end]);
}

// ---------------------------------------------------------------------------
// File helpers and validation
// ---------------------------------------------------------------------------

function pngSize(file) {
  const data = readFileSync(file);
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (data.length < 24 || signature.some((byte, index) => data[index] !== byte)) return null;
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

const DIST_EXCLUDES = [
  /^src\//, // intermediate HTML copies; the root copies are the real pages
  /(^|\/)\.gitkeep$/,
  /(^|\/)\.DS_Store$/,
  /(^|\/)Thumbs\.db$/,
  /(^|\/)GENERATE_ICONS\.txt$/,
  /\.map$/,
];

function listFiles(baseDir, excludes = []) {
  const files = [];
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = relative(baseDir, full).split(sep).join('/');
        if (excludes.some((pattern) => pattern.test(rel))) continue;
        files.push({ rel, full });
      }
    }
  };
  walk(baseDir);
  return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

function toZipEntry({ rel, full }, rename = rel) {
  return { name: rename, data: readFileSync(full), mtime: statSync(full).mtime };
}

function isInsideDist(relPath) {
  const full = resolve(distDir, relPath);
  return full === distDir || full.startsWith(distDir + sep) ? full : null;
}

function validateExtension() {
  const manifestPath = join(distDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    fail('No built extension found in dist/. Run "npm run build" first (or use "npm run zip").');
  }

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.manifest_version !== 3) fail('dist/manifest.json is not Manifest V3. Rebuild first.');
  if (manifest.version !== pkg.version) {
    fail(
      `Version mismatch: package.json is ${pkg.version} but dist/manifest.json is ${manifest.version}. ` +
        'Update both versions (public/manifest.json and package.json) and rebuild.',
    );
  }

  // Chrome Web Store limit for the manifest short description.
  const description = typeof manifest.description === 'string' ? manifest.description.trim() : '';
  if (!description) fail('manifest.description is missing. It is the store short description.');
  if (description.length > 132) {
    fail(
      `manifest.description is ${description.length} characters; the Chrome Web Store limit is 132. ` +
        'Shorten public/manifest.json and rebuild.',
    );
  }

  const referenced = new Set();
  const ICON_SIZES = [16, 32, 48, 128];
  if (!manifest.icons) fail('manifest.icons is missing; the extension needs 16/32/48/128 px icons.');
  for (const size of ICON_SIZES) {
    if (!manifest.icons[String(size)]) fail(`manifest.icons is missing the ${size}px icon.`);
  }
  for (const [size, rel] of Object.entries(manifest.icons)) {
    referenced.add(rel);
    const full = isInsideDist(rel);
    if (!full || !existsSync(full)) fail(`manifest.icons[${size}] points at a missing file: ${rel}`);
    if (/^\d+$/.test(size)) {
      const dims = pngSize(full);
      if (!dims) fail(`manifest.icons[${size}] is not a valid PNG: ${rel}`);
      if (dims.width !== Number(size) || dims.height !== Number(size)) {
        fail(
          `Icon ${rel} is ${dims.width}x${dims.height} but manifest.icons[${size}] expects ${size}x${size}.`,
        );
      }
    }
  }
  for (const [size, rel] of Object.entries(manifest.action?.default_icon || {})) {
    referenced.add(rel);
    const full = isInsideDist(rel);
    if (!full || !existsSync(full)) {
      fail(`manifest.action.default_icon[${size}] points at a missing file: ${rel}`);
    }
  }
  if (manifest.background?.service_worker) referenced.add(manifest.background.service_worker);
  if (manifest.action?.default_popup) referenced.add(manifest.action.default_popup);
  if (manifest.options_page) referenced.add(manifest.options_page);
  if (manifest.options_ui?.page) referenced.add(manifest.options_ui.page);
  for (const script of manifest.content_scripts || []) {
    for (const file of [...(script.js || []), ...(script.css || [])]) referenced.add(file);
  }
  for (const resource of manifest.web_accessible_resources || []) {
    const list = Array.isArray(resource) ? resource : resource.resources || [];
    for (const file of list) {
      if (!file.includes('*')) referenced.add(file);
    }
  }
  if (referenced.size === 0) fail('Could not find any files referenced by dist/manifest.json.');
  for (const rel of referenced) {
    const full = isInsideDist(rel);
    if (!full || !existsSync(full)) fail(`dist/manifest.json references a missing file: ${rel}`);
  }

  return { manifest, description };
}

function collectStoreEntries() {
  const required = ['README.md', 'listing.md', 'privacy-policy.md'];
  for (const file of required) {
    if (!existsSync(join(storeDir, file))) {
      fail(`Store listing file is missing: store/${file}. It is required to build the store-assets zip.`);
    }
  }

  const screenshotDir = join(storeDir, 'screenshots');
  if (!existsSync(screenshotDir)) {
    fail('store/screenshots/ is missing. At least one 1280x800 screenshot is required.');
  }
  const screenshots = listFiles(screenshotDir).filter((file) => file.rel.toLowerCase().endsWith('.png'));
  if (screenshots.length === 0) fail('store/screenshots/ contains no PNG screenshots.');
  if (screenshots.length > 5) {
    fail(`store/screenshots/ has ${screenshots.length} screenshots; the Chrome Web Store accepts at most 5.`);
  }
  for (const file of screenshots) {
    const dims = pngSize(file.full);
    if (!dims || dims.width !== 1280 || dims.height !== 800) {
      fail(
        `Screenshot store/screenshots/${file.rel} must be exactly 1280x800 ` +
          `(got ${dims ? `${dims.width}x${dims.height}` : 'not a PNG'}).`,
      );
    }
  }

  const promoFiles = [
    { rel: 'promo/small-promo-tile-440x280.png', width: 440, height: 280 },
    { rel: 'promo/marquee-promo-tile-1400x560.png', width: 1400, height: 560 },
  ];
  for (const promo of promoFiles) {
    const full = join(storeDir, promo.rel);
    if (!existsSync(full)) {
      console.warn(`\u26a0\ufe0f  Optional promo image missing: store/${promo.rel}`);
      continue;
    }
    const dims = pngSize(full);
    if (!dims || dims.width !== promo.width || dims.height !== promo.height) {
      fail(
        `Promo image store/${promo.rel} must be exactly ${promo.width}x${promo.height} ` +
          `(got ${dims ? `${dims.width}x${dims.height}` : 'not a PNG'}).`,
      );
    }
  }

  // The listing kit gets all extension icons (including the 128px store icon).
  const iconEntries = ['icon16.png', 'icon32.png', 'icon48.png', 'icon128.png', 'icon.svg']
    .map((name) => join(distDir, 'icons', name))
    .filter((full) => existsSync(full))
    .map((full) => ({
      rel: `icons/${full.split(/[\\/]/).pop()}`,
      full,
    }));
  if (!iconEntries.some((entry) => entry.rel === 'icons/icon128.png')) {
    fail('dist/icons/icon128.png is missing; it is needed as the 128px Chrome Web Store icon.');
  }

  const storeEntries = listFiles(storeDir, [/(^|\/)\.gitkeep$/, /(^|\/)\.DS_Store$/]).map((file) =>
    toZipEntry(file),
  );
  return [...storeEntries, ...iconEntries.map((file) => toZipEntry(file))];
}

// ---------------------------------------------------------------------------
// Package
// ---------------------------------------------------------------------------

const { manifest, description } = validateExtension();
const extensionEntries = listFiles(distDir, DIST_EXCLUDES).map((file) => toZipEntry(file));
if (!extensionEntries.some((entry) => entry.name === 'manifest.json')) {
  fail('dist/manifest.json is missing from the collected extension files.');
}
const storeEntries = collectStoreEntries();

mkdirSync(releaseDir, { recursive: true });
const baseName = `ai-assistant-reply-${pkg.version}`;
const extensionOutput = join(releaseDir, `${baseName}.zip`);
const storeOutput = join(releaseDir, `${baseName}-store-assets.zip`);
const extensionZip = makeZip(extensionEntries);
const storeZip = makeZip(storeEntries);
writeFileSync(extensionOutput, extensionZip);
writeFileSync(storeOutput, storeZip);

console.log(`\n\u2705 Verified ${manifest.name} ${manifest.version}`);
console.log(`   Manifest description: ${description.length}/132 characters`);
console.log('   Icons: 16, 32, 48 and 128 px present with matching dimensions');
console.log(
  `\n\ud83d\udce6 Extension upload (${extensionEntries.length} files, ${kb(extensionZip.length)}):\n   ${relative(root, extensionOutput)}`,
);
console.log(
  `\ud83c\udfa8 Store listing kit (${storeEntries.length} files, ${kb(storeZip.length)}):\n   ${relative(root, storeOutput)}`,
);
console.log('\nUpload the extension zip to the Chrome Web Store; use the store listing kit for the listing fields, screenshots and graphics.\n');
