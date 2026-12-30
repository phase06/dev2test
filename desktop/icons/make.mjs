// Draws every icon file from the three SVGs in this folder. Run it after changing one of them:
//   npm install --no-save playwright && npx playwright install chromium && node desktop/icons/make.mjs
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const at = (f) => fileURLToPath(new URL(f, import.meta.url));
const browser = await chromium.launch();
const page = await browser.newPage();

/** An SVG drawn at a size, `inset` of it left free on each side: { png, rgba }. */
async function draw(svg, size, inset = 0) {
  const src = `data:image/svg+xml;base64,${fs.readFileSync(at(svg)).toString('base64')}`;
  const r = await page.evaluate(async ([src, size, inset]) => {
    const img = Object.assign(new Image(), { src });
    await img.decode();
    const c = Object.assign(document.createElement('canvas'), { width: size, height: size });
    const g = c.getContext('2d');
    g.drawImage(img, size * inset, size * inset, size * (1 - 2 * inset), size * (1 - 2 * inset));
    return { png: c.toDataURL('image/png').split(',')[1], rgba: Array.from(g.getImageData(0, 0, size, size).data) };
  }, [src, size, inset]);
  return { size, png: Buffer.from(r.png, 'base64'), rgba: r.rgba };
}
const icon = (size, inset) => draw(size <= 32 ? 'icon-small.svg' : 'icon.svg', size, inset);

/** The bitmap form that Windows and NSIS want below 256 px: BGRA from the bottom row up, then an empty mask. */
function bitmap({ size, rgba }) {
  const head = Buffer.alloc(40);
  head.writeUInt32LE(40, 0);
  head.writeInt32LE(size, 4);
  head.writeInt32LE(size * 2, 8);
  head.writeUInt16LE(1, 12);
  head.writeUInt16LE(32, 14);
  const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const from = (y * size + x) * 4;
    px.set([rgba[from + 2], rgba[from + 1], rgba[from], rgba[from + 3]], ((size - 1 - y) * size + x) * 4);
  }
  return Buffer.concat([head, px, Buffer.alloc(Math.ceil(size / 32) * 4 * size)]);
}

function ico(images) {
  const data = images.map((i) => (i.size >= 256 ? i.png : bitmap(i)));
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ size }, n) => {
    const e = 6 + 16 * n;
    head.writeUInt8(size % 256, e);
    head.writeUInt8(size % 256, e + 1);
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(data[n].length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += data[n].length;
  });
  return Buffer.concat([head, ...data]);
}

function icns(entries) {
  const block = (type, data) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, 'latin1');
    head.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([head, data]);
  };
  return block('icns', Buffer.concat(entries.map(([type, i]) => block(type, i.png))));
}

const all = async (sizes, inset) => Promise.all(sizes.map((s) => icon(s, inset)));

fs.writeFileSync(at('icon.ico'), ico(await all([16, 24, 32, 48, 64, 128, 256])));

// macOS icons leave a margin: the tile is 824 of 1024.
const mac = Object.fromEntries((await all([32, 64, 128, 256, 512, 1024], 100 / 1024)).map((i) => [i.size, i]));
fs.writeFileSync(at('icon.icns'), icns([
  ['ic11', mac[32]], ['ic12', mac[64]], ['ic07', mac[128]], ['ic13', mac[256]], ['ic08', mac[256]],
  ['ic14', mac[512]], ['ic09', mac[512]], ['ic10', mac[1024]],
]));

fs.mkdirSync(at('linux'), { recursive: true });
for (const i of await all([16, 32, 48, 64, 128, 256, 512])) fs.writeFileSync(at(`linux/${i.size}x${i.size}.png`), i.png);

// Electron picks the @2x file by its name, and knows a macOS template image by the "Template" at the end.
for (const [name, svg] of [['tray', 'icon-small.svg'], ['trayTemplate', 'tray-template.svg']]) {
  fs.writeFileSync(at(`${name}.png`), (await draw(svg, 16)).png);
  fs.writeFileSync(at(`${name}@2x.png`), (await draw(svg, 32)).png);
}

fs.mkdirSync(at('../../ui/public'), { recursive: true });
fs.copyFileSync(at('icon-small.svg'), at('../../ui/public/favicon.svg'));
await browser.close();
