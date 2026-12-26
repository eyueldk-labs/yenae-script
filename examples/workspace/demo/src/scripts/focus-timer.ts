import { defineScript, window, tray, hotkey, notify } from "@yenae/script";
import Timer from "./timer";

// A small always-on-top timer window, with a tray icon and a hotkey to pause.
export default defineScript({
  name: "Focus timer",
  description: "A small timer that stays on top. Ctrl+Alt+P pauses it.",
  icon: "timer",
  params: {
    minutes: { type: "number", label: "Minutes", min: 1, max: 120, default: 25 },
  },
  async run({ params: { minutes } }) {
    let left = minutes * 60;
    let paused = false;
    // The window's title too: kept on top and made small, a widget shows just that.
    const clock = () => `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
    const win = await window({
      view: Timer,
      id: "timer", // started again, it is the same window
      size: [260, 120],
      at: "top-right",
      onTop: true,
      frame: false,
      state: { left, paused },
      api: {
        pause: () => {
          paused = !paused;
          win.set({ state: { left, paused } });
        },
      },
    });
    const tick = setInterval(() => {
      if (paused) return;
      left = Math.max(0, left - 1);
      win.set({ title: clock(), state: { left, paused } });
      if (left === 0) {
        notify({ title: "Focus timer", body: "Time's up." });
        win.close();
      }
    }, 1000);
    const icon = await tray({
      tooltip: "Focus timer",
      menu: [
        { label: "Show", onClick: () => win.focus() },
        { separator: true },
        { label: "Stop", onClick: () => win.close() },
      ],
    });
    const keys = await hotkey({ keys: "Ctrl+Alt+P", onPress: () => win.api.pause() }).catch(() => undefined);
    await win.closed;
    clearInterval(tick);
    icon.close();
    keys?.close();
  },
});
