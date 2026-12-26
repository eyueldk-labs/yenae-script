import { dlopen, ptr } from "bun:ffi";

/**
 * Ends a process and what it started, asking Windows directly. `taskkill /T` does the same,
 * but it is a program of its own to start, and it looks the processes up through WMI, which
 * can take seconds on a busy computer.
 */

const PROCESS_TERMINATE = 0x1;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const TH32CS_SNAPPROCESS = 0x2;
const INVALID_HANDLE = 0xffff_ffff_ffff_ffffn;
/** PROCESSENTRY32W on 64-bit Windows. */
const ENTRY = { size: 568, pid: 8, parent: 32 };

let kernel32: ReturnType<typeof load> | undefined;
const load = () =>
  dlopen("kernel32.dll", {
    CreateToolhelp32Snapshot: { args: ["u32", "u32"], returns: "u64" },
    Process32FirstW: { args: ["u64", "ptr"], returns: "i32" },
    Process32NextW: { args: ["u64", "ptr"], returns: "i32" },
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
    GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    TerminateProcess: { args: ["u64", "u32"], returns: "i32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
  }).symbols;

type Kernel32 = ReturnType<typeof load>;

/** The processes each process started, by process id. */
function children(k: Kernel32) {
  const by = new Map<number, number[]>();
  const snapshot = k.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot === INVALID_HANDLE) throw new Error("Windows didn't list its processes.");
  const entry = new DataView(new ArrayBuffer(ENTRY.size));
  entry.setUint32(0, ENTRY.size, true);
  const at = ptr(entry);
  for (let more = k.Process32FirstW(snapshot, at); more; more = k.Process32NextW(snapshot, at)) {
    const parent = entry.getUint32(ENTRY.parent, true);
    by.set(parent, [...(by.get(parent) ?? []), entry.getUint32(ENTRY.pid, true)]);
  }
  k.CloseHandle(snapshot);
  return by;
}

/** When a process started, in Windows' own count. */
function startedAt(k: Kernel32, handle: bigint) {
  const times = new BigUint64Array(4);
  const at = (i: number) => ptr(times, i * 8);
  return k.GetProcessTimes(handle, at(0), at(1), at(2), at(3)) ? times[0]! : 0n;
}

export function killTreeWindows(root: number) {
  const k = (kernel32 ??= load());
  const started = children(k);
  const end = (pid: number, parentStart: bigint) => {
    const handle = k.OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (!handle) return; // It has ended.
    const start = startedAt(k, handle);
    // Older than its parent: that one had another process's number, given out again since.
    const own = start >= parentStart;
    if (own) k.TerminateProcess(handle, 1);
    k.CloseHandle(handle);
    if (own) for (const child of started.get(pid) ?? []) end(child, start);
  };
  end(root, 0n);
}
