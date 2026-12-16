import { useScript, Button, DragArea } from "@yenae/script/view";

// The timer's window: drag it by its body, pause or close it.
export default function Timer() {
  const { state, api, window } = useScript<{ left: number; paused: boolean }>();
  const m = Math.floor(state.left / 60);
  const s = String(state.left % 60).padStart(2, "0");
  return (
    <DragArea className="flex h-full items-center justify-between gap-3 rounded-xl border bg-background px-4">
      <span className="text-4xl font-semibold tabular-nums">
        {m}:{s}
      </span>
      <div className="flex gap-1">
        <Button size="sm" variant="secondary" onClick={() => api.pause()}>
          {state.paused ? "Go" : "Pause"}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => window.close()} aria-label="Close">
          ✕
        </Button>
      </div>
    </DragArea>
  );
}
