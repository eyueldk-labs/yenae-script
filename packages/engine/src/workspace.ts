import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ICONS } from "@yenae/script";
import { insideWorkspace, SDK_SOURCE } from "./paths";

const ICON_LIST = ICONS.map((i) => `\`${i}\``).join(", ");

const SDK_VERSION = "0.1.0";

export const AGENTS_MD = `# Yenae Script workspace

Scripts live in packages: each folder with a \`package.json\` is a package, a normal TypeScript
project. Its entry file (\`main\` in package.json, usually \`src/index.ts\`) exports the scripts:
every \`defineScript\` it exports (default or named) is one script in the app.

\`\`\`
photo-tools/
  package.json        # name, dependencies, "main": "src/index.ts"
  tsconfig.json       # "@/*" points at src/ (as shadcn expects)
  src/
    index.ts          # export { default } from "./scripts/resize";
                      # export { default as rename } from "./scripts/rename";
    scripts/
      resize.ts       # export default defineScript({ … })
      rename.ts
    lib/              # shared code
  dist/               # built by the app (pages); don't edit
\`\`\`

- A new script usually gets a package of its own; put scripts that belong together in one package.
- Add npm packages with \`bun add <pkg>\` inside the package. The app installs when package.json changes.
- Every package depends on \`"@yenae/script": "file:../.yenae/sdk"\` (the app's SDK).
- Scripts run with Bun from their package folder. (How scripts are grouped in the app's
  launcher is separate, and kept by the app.)

## Writing a script

Keep scripts minimal: do exactly what the person asked, plus only what the task can't do
without. Don't add extra features, options or settings. People want to press Run and get the
result, so pick sensible values yourself, and only add a form field for something that truly
differs from run to run (like which folder). Every field gets a default that works.

\`\`\`ts
import { defineScript, text, number, boolean, select, file, folder, secret, ask, show } from "@yenae/script";
import { homedir } from "node:os";
import { join } from "node:path";

export default defineScript({
  name: "Resize images",
  description: "Shrink every image in a folder.",
  icon: "image", // the tile icon; see ICONS in yenae-script for the names
  params: {
    // Only what changes from run to run, each with a default that works.
    source: folder().label("Images").default(join(homedir(), "Pictures")),
  },
  // Suggested schedule; the user switches it on in the app.
  // schedule: { every: "10m" },
  async run({ source }) {
    const width = 1280; // a sensible fixed choice, not a setting
    console.log("plain output shows live in the app");
    if (!(await ask.confirm(\`Resize images in \${source}?\`))) return "Cancelled";
    show.table([{ file: "a.png", before: "2 MB", after: "300 KB" }]);
    show.markdown("**Done**");
    return "Resized 1 image"; // a returned string, array of rows or object is shown as the result
  },
});
\`\`\`

- Give every script a short \`name\`, a one-line \`description\` and an \`icon\`: the app shows them on its tile.
  Icons: ${ICON_LIST}.
- Params become a form; most scripts need none or one. Kinds: \`text\`, \`number\`, \`boolean\`, \`select\`, \`file\`, \`folder\`,
  and \`secret\` for passwords, API keys and tokens (hidden in the form, never kept in run history).
  Modifiers: \`.label()\`, \`.describe()\`, \`.default()\`, \`.optional()\`.
- Need checks on the values (patterns, lengths, emails…)? \`params\` can be a Zod 4 object instead
  (\`bun add zod\` in the package). The app draws the same form from it and checks values with it:
  \`\`\`ts
  params: z.object({
    folder: z.string().meta({ kind: "folder", title: "Photos" }),   // kind: "folder" | "file" | "secret"
    days: z.number().int().min(1).default(30).meta({ title: "Older than (days)" }),
    email: z.email().optional().describe("Where to send the report"),  // describe() is the hint
  }),
  \`\`\`
- A script can have a **page**: a React component the app shows in its own small window (the
  person can pin it on top). Use a \`.tsx\` file; React, Tailwind and shadcn's helpers are set up
  in the package the first time (\`bunx shadcn add button\` then works; components land in
  \`src/components/ui/\`). \`run\` and \`actions\` get \`{ page }\` to send the page new state:
  \`\`\`tsx
  export default defineScript({
    name: "Focus timer",
    page: { width: 320, height: 240, onTop: true, render: ({ state, call }) => (
      <div className="p-4">
        <div className="text-4xl tabular-nums">{state?.left ?? "--:--"}</div>
        <Button onClick={() => call("pause")}>Pause</Button>
      </div>
    ) },                                   // or just: page: ({ state }) => <div>…</div>
    actions: { pause: async (data, { page }) => { /* … */ } },
    async run(params, { page }) { page.update({ left: "24:59" }); },
  });
  \`\`\`
  The page runs in a browser: keep Node-only code (fs, child_process…) in run and actions.
- Ask while running: \`ask.text\`, \`ask.select\`, \`ask.confirm\`, \`ask.file\`, \`ask.folder\`.
- Show results: \`show.text\`, \`show.markdown\`, \`show.table(rows)\`.
- Keep all work inside \`run\`. The app imports the file to read its params, so top-level code runs then too.
- Make scripts work on Windows and Linux (macOS later) when you can. Prefer Bun/Node APIs
  (\`node:fs\`, \`fetch\`, \`Bun.spawn\` with an argument array) over shell commands; build paths
  with \`path.join\` and \`os.homedir()\`/\`os.tmpdir()\`, never hardcoded \`C:\\…\` or \`/home/…\`.
  Avoid tools that only one system has (PowerShell, bash, \`open\`, \`xdg-open\`). If something truly
  differs, branch on \`process.platform\`, and if a script can only work on one system, say so in
  its description.

## Tools for agents

The Yenae Script MCP server (see \`.mcp.json\`) can list scripts, run them with params,
answer their questions, read run output and set schedules. After writing a script,
run it through MCP to check it works.
`;

export function ensureWorkspace(workspace: string, mcp: { url: string; token: string }) {
  mkdirSync(join(workspace, ".yenae", "sdk"), { recursive: true });

  // The SDK is copied into the workspace so projects can depend on it without npm.
  const sdkDir = join(workspace, ".yenae", "sdk");
  const src = readFileSync(SDK_SOURCE, "utf8");
  writeIfChanged(join(sdkDir, "index.ts"), src);
  writeIfChanged(
    join(sdkDir, "package.json"),
    JSON.stringify(
      { name: "@yenae/script", version: SDK_VERSION, type: "module", main: "index.ts", types: "index.ts", exports: { ".": "./index.ts" } },
      null,
      2,
    ) + "\n",
  );

  // Kept current with the app, unless someone rewrote it by hand.
  const agentsMd = join(workspace, "AGENTS.md");
  if (!existsSync(agentsMd) || readFileSync(agentsMd, "utf8").startsWith("# Yenae Script workspace\n")) writeIfChanged(agentsMd, AGENTS_MD);
  writeIfMissing(join(workspace, "CLAUDE.md"), "@AGENTS.md\n");
  // .mcp.json holds the engine token, so keep it out of git.
  writeIfMissing(join(workspace, ".gitignore"), "node_modules/\n.yenae/\n.mcp.json\n");

  // Agents opened in the workspace find the MCP server here.
  const mcpPath = join(workspace, ".mcp.json");
  let mcpJson: any = {};
  try {
    mcpJson = JSON.parse(readFileSync(mcpPath, "utf8"));
  } catch {}
  mcpJson.mcpServers ??= {};
  mcpJson.mcpServers["yenae-script"] = {
    type: "http",
    url: mcp.url,
    headers: { Authorization: `Bearer ${mcp.token}` },
  };
  writeIfChanged(mcpPath, JSON.stringify(mcpJson, null, 2) + "\n");
}

/**
 * A brand-new scripts folder gets one "Examples" project, so the app opens with something
 * to try. Done once: delete the examples and they stay gone.
 */
export function seedExamples(workspace: string) {
  const marker = join(workspace, ".yenae", "examples-added");
  if (existsSync(marker)) return;
  const hasProject = readdirSync(workspace, { withFileTypes: true }).some(
    (d) => d.isDirectory() && !d.name.startsWith(".") && existsSync(join(workspace, d.name, "package.json")),
  );
  // The examples: one package with two scripts.
  if (!hasProject && !existsSync(join(workspace, "examples")))
    writePackage(
      workspace,
      "examples",
      Object.entries(EXAMPLES).map(([file, body]) => ({ exportAs: file.replace(/\.ts$/, "").replace(/-(\w)/g, (_m, c) => c.toUpperCase()), file, body })),
    );
  mkdirSync(join(workspace, ".yenae"), { recursive: true });
  writeFileSync(marker, new Date().toISOString() + "\n");
}

const EXAMPLES: Record<string, string> = {
  "say-hello.ts": `import { defineScript, text, number, ask, show } from "@yenae/script";

// A first script: fill in the form, press Run now, then answer its question.
export default defineScript({
  name: "Say hello",
  description: "Try me: fill in your name, press Run now and answer the question.",
  icon: "message",
  params: {
    name: text().label("Your name").default("friend"),
    times: number({ min: 1, max: 5 }).label("How many times").default(2),
  },
  async run({ name, times }) {
    for (let i = 1; i <= times; i++) {
      console.log(\`Hello, \${name}!\`);
      await Bun.sleep(400);
    }
    const colour = await ask.select("Pick a colour", ["Red", "Green", "Blue"]);
    show.markdown(\`**Nice to meet you, \${name}.** You picked \${colour.toLowerCase()}.\`);
  },
});
`,
  "biggest-files.ts": `import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { defineScript, folder, show } from "@yenae/script";

/** 532 -> "532 B", 48213 -> "47.1 KB", 3e9 -> "2.79 GB". */
const readable = (b: number) =>
  b < 1024 ? \`\${b} B\` : b < 1024 ** 2 ? \`\${(b / 1024).toFixed(1)} KB\` : b < 1024 ** 3 ? \`\${(b / 1024 ** 2).toFixed(1)} MB\` : \`\${(b / 1024 ** 3).toFixed(2)} GB\`;

// Lists the biggest files in a folder, as a table.
export default defineScript({
  name: "Biggest files",
  description: "Shows the 15 biggest files in a folder you choose.",
  icon: "chart",
  params: {
    dir: folder().label("Folder to check"),
  },
  async run({ dir }) {
    const rows = readdirSync(dir)
      .map((name) => {
        try {
          const s = statSync(join(dir, name));
          return s.isFile() ? { file: name, size: readable(s.size), bytes: s.size } : null;
        } catch {
          return null;
        }
      })
      .filter((r) => r !== null)
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 15)
      .map(({ file, size }) => ({ file, size }));
    if (!rows.length) return "No files in that folder.";
    show.table(rows);
  },
});
`,
};

/**
 * Writes a package: package.json (entry src/index.ts), tsconfig.json, src/index.ts exporting the
 * scripts, and each script in src/scripts/. \`exportAs\` "default" makes it the package's main script.
 */
export function writePackage(workspace: string, slug: string, scripts: { exportAs: string; file: string; body: string }[]) {
  const dir = insideWorkspace(workspace, slug);
  mkdirSync(join(dir, "src", "scripts"), { recursive: true });
  const json = (f: string, v: unknown) => writeFileSync(join(dir, f), JSON.stringify(v, null, 2) + "\n");
  json("package.json", { name: slug, private: true, type: "module", main: "src/index.ts", dependencies: { "@yenae/script": "file:../.yenae/sdk" } });
  json("tsconfig.json", {
    compilerOptions: {
      target: "ESNext",
      module: "Preserve",
      moduleResolution: "Bundler",
      jsx: "react-jsx",
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      allowImportingTsExtensions: true,
      paths: { "@/*": ["./src/*"] },
    },
    include: ["src"],
  });
  writeFileSync(join(dir, ".gitignore"), "node_modules/\ndist/\n");
  for (const sc of scripts) writeFileSync(join(dir, "src", "scripts", sc.file), sc.body);
  const lines = scripts.map((sc) => {
    const mod = `./scripts/${sc.file.replace(/\.[mc]?[tj]sx?$/, "")}`;
    return sc.exportAs === "default" ? `export { default } from "${mod}";` : `export { default as ${sc.exportAs} } from "${mod}";`;
  });
  writeFileSync(join(dir, "src", "index.ts"), `// The scripts in this package: each export is a script in Yenae Script.\n${lines.join("\n")}\n`);
}

/** A new script in a package of its own (a number is added if the name is taken). Returns its id. */
export function createPackage(workspace: string, name: string, description: string): string {
  const base = slugify(name.replace(/\.[mc]?[tj]sx?$/, ""));
  if (!base) throw new Error("Give the script a name.");
  let slug = base;
  for (let n = 2; existsSync(insideWorkspace(workspace, slug)); n++) slug = `${base}-${n}`;
  const title = name.trim().replace(/\.[mc]?[tj]sx?$/, "").replace(/[-_]+/g, " ");
  writePackage(workspace, slug, [{ exportAs: "default", file: `${slug}.ts`, body: scriptTemplate(title.charAt(0).toUpperCase() + title.slice(1), description) }]);
  return slug;
}

export function scriptTemplate(name: string, description: string) {
  return `import { defineScript, show } from "@yenae/script";

export default defineScript({
  name: ${JSON.stringify(name)},
  description: ${JSON.stringify(description)},
  async run() {
    show.text("Hello");
  },
});
`;
}

export function slugify(s: string) {
  return s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function writeIfMissing(path: string, content: string) {
  if (!existsSync(path)) writeFileSync(path, content);
}

function writeIfChanged(path: string, content: string) {
  try {
    if (readFileSync(path, "utf8") === content) return;
  } catch {}
  writeFileSync(path, content);
}
