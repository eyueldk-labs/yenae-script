/**
 * Draws everything that carries the logo from src-tauri/icons/icon.svg: the app icon in every
 * size, the tray's icons, the Windows installer's side picture, and the icons for installing it on
 * another device (public/). Run again when the logo changes:
 *
 *   bun apps/desktop/scripts/brand-icons.tsx          all of them
 *   bun apps/desktop/scripts/brand-icons.tsx --web    only the ones in public/
 */
import { renderToStaticMarkup } from "react-dom/server";
import { chromium } from "playwright";
import { Folder, Play } from "lucide-react";
import { join } from "node:path";
import { mkdtempSync, copyFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { $ } from "bun";

const app = join(import.meta.dir, "..");
const icons = join(app, "src-tauri/icons");
const logo = await Bun.file(join(icons, "icon.svg")).text();
const font = Buffer.from(await Bun.file(Bun.resolveSync("@fontsource-variable/figtree/files/figtree-latin-wght-normal.woff2", app)).arrayBuffer()).toString("base64");
const STATES = { idle: "", running: "#12a5bd", waiting: "#ffb020", failed: "#e0372b", done: "#1fae5f" };

const browser = await chromium.launch();
const page = await browser.newPage();
async function draw(width: number, height: number, body: string) {
  await page.setViewportSize({ width, height });
  await page.setContent(
    `<style>@font-face{font-family:Figtree;font-weight:300 900;src:url(data:font/woff2;base64,${font})}*{margin:0}body{font-family:Figtree;width:${width}px;height:${height}px;position:relative}svg{display:block}.fill>svg{width:100%;height:100%}</style>${body}`,
  );
  await page.evaluate(() => document.fonts.ready);
  return page.screenshot({ omitBackground: true });
}
/** A PNG's pixels, as rows of RGBA. */
const pixels = async (png: Buffer) =>
  Buffer.from(
    await page.evaluate(async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const c = new OffscreenCanvas(img.width, img.height).getContext("2d")!;
      c.drawImage(img, 0, 0);
      return Array.from(c.getImageData(0, 0, img.width, img.height).data);
    }, `data:image/png;base64,${png.toString("base64")}`),
  );

// For other devices. Phones cut these to their own shape: full colour to the edges, and the logo inside the part they keep.
const web = (size: number, body: string) => draw(size, size, `<div class="fill" style="width:${size}px;height:${size}px">${body}</div>`);
const full = (zoom: number) => logo.replace("<rect", `<rect width="64" height="64" fill="#2457e6"/><g transform="translate(32 32) scale(${zoom}) translate(-32 -32)"><rect`).replace("</svg>", "</g></svg>");
for (const size of [192, 512]) await Bun.write(join(app, `public/app-${size}.png`), await web(size, logo));
await Bun.write(join(app, "public/app-maskable-512.png"), await web(512, full(0.8)));
await Bun.write(join(app, "public/app-apple-180.png"), await web(180, full(1)));
if (process.argv.includes("--web")) {
  await browser.close();
  process.exit();
}

// The app icon, in every size the installers and Windows want.
const source = join(icons, "app-icon.png");
await Bun.write(source, await draw(1024, 1024, `<div class="fill" style="width:1024px;height:1024px">${logo}</div>`));
const tmp = mkdtempSync(join(tmpdir(), "icons-"));
await $`bun x tauri icon ${source} -o ${tmp}`.cwd(app).quiet();
for (const f of readdirSync(icons)) if (f !== "app-icon.png" && readdirSync(tmp).includes(f)) copyFileSync(join(tmp, f), join(icons, f));
rmSync(tmp, { recursive: true });

// The tray: the logo with a dot for how things are, and the menu's two small glyphs.
for (const [state, colour] of Object.entries(STATES)) {
  const dot = colour && `<i style="position:absolute;right:0;bottom:0;width:11px;height:11px;border-radius:50%;background:${colour};border:2px solid #fff"></i>`;
  await Bun.write(join(icons, `tray/state-${state}.rgba`), await pixels(await draw(32, 32, `<div class="fill" style="width:32px;height:32px">${logo}</div>${dot}`)));
}
for (const [name, Icon] of Object.entries({ folder: Folder, script: Play }))
  await Bun.write(join(icons, `tray/${name}.rgba`), await pixels(await draw(32, 32, renderToStaticMarkup(<Icon size={32} color="#4a78f0" strokeWidth={2.25} />))));

// The installer's side picture: a 24-bit bitmap, rows from the bottom up.
const [W, H] = [164, 314];
const side = await pixels(
  await draw(
    W,
    H,
    `<div style="position:absolute;inset:0;background:#eef2ff;color:#14171f;padding:26px 18px;box-sizing:border-box"><div class="fill" style="width:52px;height:52px">${logo}</div>
     <p style="font-size:21px;font-weight:700;letter-spacing:-.02em;margin-top:18px">Yenae Script</p><p style="font-size:13px;line-height:1.45;margin-top:8px;color:#4d5668">Your own little scripts, one click away.</p></div>`,
  ),
);
const row = Math.ceil((W * 3) / 4) * 4;
const bmp = Buffer.alloc(54 + row * H);
bmp.write("BM");
bmp.writeUInt32LE(bmp.length, 2);
bmp.writeUInt32LE(54, 10);
bmp.writeUInt32LE(40, 14);
bmp.writeInt32LE(W, 18);
bmp.writeInt32LE(H, 22);
bmp.writeUInt16LE(1, 26);
bmp.writeUInt16LE(24, 28);
bmp.writeUInt32LE(row * H, 34);
for (let y = 0; y < H; y++)
  for (let x = 0; x < W; x++) {
    const from = (y * W + x) * 4;
    const to = 54 + (H - 1 - y) * row + x * 3;
    bmp[to] = side[from + 2]!;
    bmp[to + 1] = side[from + 1]!;
    bmp[to + 2] = side[from]!;
  }
await Bun.write(join(app, "src-tauri/windows/sidebar.bmp"), bmp);
await browser.close();
console.log("Drew the app, tray and installer icons.");
