/**
 * Opens a script in VS Code or Cursor when one is installed. Returns false when neither is:
 * the app then opens the file with the system's default app (Tauri's opener).
 */
export function openInEditor(workspace: string, file: string): boolean {
  const code = Bun.which("code") ?? Bun.which("cursor");
  if (!code) return false;
  Bun.spawn([code, workspace, "--goto", file], { stdio: ["ignore", "ignore", "ignore"], windowsHide: true } as any);
  return true;
}

/** Opens a web page in the person's browser. */
export function openPage(url: string) {
  if (!/^https?:\/\//.test(url)) throw new Error(`Not a web address: ${url}`);
  const cmd = process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", url] : process.platform === "darwin" ? ["open", url] : ["xdg-open", url];
  Bun.spawn(cmd, { stdio: ["ignore", "ignore", "ignore"], windowsHide: true });
}
