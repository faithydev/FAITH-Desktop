'use strict';
/**
 * Draws build/portable-splash.bmp: what the portable .exe shows while it unpacks itself (a few
 * seconds on each start), instead of nothing at all. Black with FAITH's mark, like the app's splash.
 * NSIS needs a 24-bit BMP, which sharp cannot write, so the file is assembled here from raw pixels.
 *   node scripts/portable-splash.js
 */
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const sharp = require(require.resolve('sharp', { paths: [path.join(root, '..', 'FAITH')] }));
const SIZE = 320;

async function main() {
  const mark = await sharp(path.join(root, 'assets', 'mark.png')).resize({ width: 110 }).png().toBuffer();
  const { height } = await sharp(mark).metadata();
  const { data } = await sharp({ create: { width: SIZE, height: SIZE, channels: 3, background: '#000000' } })
    .composite([{ input: mark, left: Math.round((SIZE - 110) / 2), top: Math.round((SIZE - height) / 2) }])
    .raw()
    .toBuffer({ resolveWithObject: true });

  const rowSize = Math.ceil((SIZE * 3) / 4) * 4;
  const pixels = Buffer.alloc(rowSize * SIZE);
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      const src = (y * SIZE + x) * 3;
      const dst = (SIZE - 1 - y) * rowSize + x * 3; // BMP rows run bottom-up, pixels are BGR
      pixels[dst] = data[src + 2];
      pixels[dst + 1] = data[src + 1];
      pixels[dst + 2] = data[src];
    }
  }
  const header = Buffer.alloc(54);
  header.write('BM', 0);
  header.writeUInt32LE(54 + pixels.length, 2);
  header.writeUInt32LE(54, 10);
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(SIZE, 18);
  header.writeInt32LE(SIZE, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(24, 28);
  header.writeUInt32LE(pixels.length, 34);
  header.writeInt32LE(2835, 38);
  header.writeInt32LE(2835, 42);
  fs.writeFileSync(path.join(root, 'build', 'portable-splash.bmp'), Buffer.concat([header, pixels]));
  console.log('build/portable-splash.bmp written');
}

main().catch((e) => { console.error(e); process.exit(1); });
