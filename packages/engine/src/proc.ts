import type { Subprocess } from "bun";
import { killTreeWindows } from "./kill-windows";

/** How long the last output of a process may take to arrive once it has ended. */
const DRAIN = 2000;
/** The same after Stop, when what is left to say matters less than ending. */
const DRAIN_STOPPED = 100;

/**
 * Ends a process and what it started. Outside Windows the process must have been started
 * `detached`: it then leads its own process group.
 */
export function killTree(proc: Subprocess) {
  if (process.platform === "win32") {
    try {
      killTreeWindows(proc.pid);
    } catch {
      Bun.spawn(["taskkill", "/pid", String(proc.pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore", windowsHide: true });
    }
    return;
  }
  // A minus sign signals the whole group. False once all of it has ended.
  const signal = (name: NodeJS.Signals | 0) => {
    try {
      return process.kill(-proc.pid, name);
    } catch {
      return false;
    }
  };
  signal("SIGTERM");
  const force = setTimeout(() => signal("SIGKILL"), 3000);
  // With nothing left of it, its number could go to another program: leave that alone.
  proc.exited.then(() => signal(0) || clearTimeout(force));
}

/**
 * Resolves a moment after a process ended. A program it started can outlive it and hold its
 * output open, so reading that must not wait for the end of it.
 */
export async function drained(proc: Subprocess, stopped: () => boolean) {
  await proc.exited;
  await new Promise<void>((resolve) => setTimeout(resolve, stopped() ? DRAIN_STOPPED : DRAIN).unref());
}

/** Reads a process's output until its end, or until `enough`. */
export async function readText(stream: ReadableStream<Uint8Array>, enough: Promise<void>, each: (text: string) => void) {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  enough.then(() => reader.cancel()).catch(() => {});
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    each(decoder.decode(value, { stream: true }));
  }
}
