import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { defineScript, ask, show } from "@yenae/script";

export default defineScript({
  name: "Disk usage",
  description: "Lists the biggest files in a folder you pick.",
  icon: "drive",
  async run() {
    const dir = await ask({ type: "folder", label: "Folder to measure" });
    const rows = readdirSync(dir)
      .map((f) => {
        try {
          const s = statSync(join(dir, f));
          return s.isFile() ? { file: f, kb: Math.round(s.size / 1024) } : null;
        } catch {
          return null;
        }
      })
      .filter((r): r is { file: string; kb: number } => !!r)
      .sort((a, b) => b.kb - a.kb)
      .slice(0, 20);
    show({ title: "Biggest files", table: rows });
  },
});
