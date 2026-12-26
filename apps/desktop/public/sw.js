// On the person's other devices only (see src/Install.tsx). The app itself always comes from
// the computer, so nothing of it is kept here: this only says what to do when the computer
// can't be reached, where the browser would show an error.
const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Yenae Script</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-content: center; justify-items: center; gap: 12px; padding: 24px; box-sizing: border-box; text-align: center; font: 16px/1.5 system-ui, sans-serif; background: light-dark(#fff, #0f1116); color: light-dark(#14171f, #eceef4) }
  p { margin: 0; max-width: 34ch }
  a { margin-top: 8px; padding: 10px 18px; border-radius: 10px; background: #2457e6; color: #fff; font-weight: 600; text-decoration: none }
</style>
<p><b>Can't reach your computer</b></p>
<p>Check that it is on and awake, and that Tailscale is connected on this device.</p>
<a href="/">Try again</a>`;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  if (e.request.mode !== "navigate" || e.request.destination !== "document") return;
  e.respondWith(fetch(e.request).catch(() => new Response(PAGE, { status: 503, headers: { "content-type": "text/html; charset=utf-8" } })));
});
