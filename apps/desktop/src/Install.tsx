import { useState, useSyncExternalStore } from "react";
import { Download, X } from "lucide-react";
import { isRemote } from "./api";

/** Chromium's offer to install the page; other browsers have it in a menu only. */
interface InstallEvent extends Event {
  prompt(): Promise<unknown>;
}

const DISMISSED = "yenae.install.dismissed";
let offer: InstallEvent | null = null;
const listeners = new Set<() => void>();
const setOffer = (e: InstallEvent | null) => {
  offer = e;
  for (const l of listeners) l();
};

// The offer can come before anything is drawn.
if (isRemote()) {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    setOffer(e as InstallEvent);
  });
  window.addEventListener("appinstalled", () => {
    dismiss();
    setOffer(null);
  });
  navigator.serviceWorker?.register("/sw.js").catch(() => {});
}

function dismiss() {
  try {
    localStorage.setItem(DISMISSED, "1");
  } catch {}
}

/** Opened from its own icon rather than in a browser tab. */
export const isInstalled = () => matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;

/** iPhones and iPads; an iPad calls itself a Mac, but a Mac has no touch screen. */
export const isIos = () => /iPhone|iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

function howTo() {
  if (isIos()) return "Tap Share, then “Add to Home Screen”.";
  if (/Macintosh/.test(navigator.userAgent) && !/Chrome|Firefox/.test(navigator.userAgent)) return "In the File menu, choose “Add to Dock”.";
  return /Android/.test(navigator.userAgent) ? "In your browser's menu, choose “Add to Home screen” or “Install”." : "In your browser's menu, look for “Install”.";
}

/** On another device: how to give the app its own icon and window there. `once` goes away for good when closed. */
export function InstallNote({ once }: { once?: boolean }) {
  const event = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => offer,
  );
  const [gone, setGone] = useState(() => once && localStorage.getItem(DISMISSED) === "1");
  if (!isRemote() || isInstalled() || gone) return null;
  return (
    <div className={once ? "update-bar install-bar" : "update-bar note-bar"} role={once ? "status" : undefined}>
      <span className="grow">
        <b>Keep it as an app on this device.</b> {!event && howTo()}
      </span>
      {event && (
        <button type="button" className="primary small-btn" onClick={() => void event.prompt().finally(() => setOffer(null))}>
          <Download size={14} aria-hidden /> Install
        </button>
      )}
      {once && (
        <button
          type="button"
          className="ib"
          aria-label="Close"
          title="Close"
          onClick={() => {
            dismiss();
            setGone(true);
          }}
        >
          <X size={16} aria-hidden />
        </button>
      )}
    </div>
  );
}
