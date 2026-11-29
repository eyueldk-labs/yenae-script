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
