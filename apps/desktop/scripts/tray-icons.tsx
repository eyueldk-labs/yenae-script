/**
 * Draws the tray icons for the SDK's ICONS (a white glyph on the brand colour) into
 * packages/engine/assets/icons/<name>.png. Run again when ICONS changes:
 *
 *   bun apps/desktop/scripts/tray-icons.tsx
 */
import { renderToStaticMarkup } from "react-dom/server";
import { chromium } from "playwright";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { ICONS } from "../../../packages/sdk/src/index";
import { iconFor } from "../src/icons";

const BRAND = "#2457e6";
const SIZE = 64;
const out = join(import.meta.dir, "../../../packages/engine/assets/icons");
mkdirSync(out, { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: SIZE, height: SIZE } });
for (const name of ICONS) {
  const Icon = iconFor(name)!;
  const svg = renderToStaticMarkup(<Icon size={40} color="#fff" strokeWidth={2.25} />);
  await page.setContent(
    `<html><body style="margin:0;background:transparent"><div style="width:${SIZE}px;height:${SIZE}px;border-radius:14px;background:${BRAND};display:grid;place-items:center">${svg}</div></body></html>`,
  );
  await page.screenshot({ path: join(out, `${name}.png`), omitBackground: true });
}
await browser.close();
console.log(`${ICONS.length} icons -> ${out}`);
