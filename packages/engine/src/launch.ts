import { existsSync } from "node:fs";
import { dirname } from "node:path";


/** Open a file in VS Code if it's installed, else in the OS default app. */
export function openInEditor(workspace: string, file: string) {
  const code = Bun.which("code") ?? Bun.which("cursor");
  if (code) {
    Bun.spawn([code, workspace, "--goto", file], { stdio: ["ignore", "ignore", "ignore"], windowsHide: true } as any);
    return;
  }
  openPath(file);
}

export function openPath(path: string) {
  const cmd =
    process.platform === "win32"
      ? ["cmd.exe", "/c", "start", "", path]
      : process.platform === "darwin"
        ? ["open", path]
        : ["xdg-open", path];
  Bun.spawn(cmd, { stdio: ["ignore", "ignore", "ignore"], windowsHide: true } as any);
}

/** Shows a file in the system's file manager (Explorer on Windows), selected where it can. */
export function revealPath(path: string) {
  if (process.platform === "win32") {
    // Explorer wants exactly /select,"C:\path with spaces": passed through as is, and not
    // hidden (windowsHide would start Explorer's window hidden, so nothing seems to happen).
    const target = existsSync(path) ? `/select,"${path}"` : `"${dirname(path)}"`;
    Bun.spawn(["explorer.exe", target], { stdio: ["ignore", "ignore", "ignore"], windowsVerbatimArguments: true } as any);
    return;
  }
  const cmd = process.platform === "darwin" ? ["open", "-R", path] : ["xdg-open", dirname(path)];
  Bun.spawn(cmd, { stdio: ["ignore", "ignore", "ignore"] });
}
