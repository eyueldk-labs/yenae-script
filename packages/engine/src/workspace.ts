import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ICONS, OLD_API } from "@yenae/script";
import { insideWorkspace, SDK_SOURCE } from "./paths";

const ICON_LIST = ICONS.map((i) => `\`${i}\``).join(", ");

const SDK_VERSION = "0.2.0";

export const AGENTS_MD = `# Yenae Script workspace

Scripts live in packages: each folder with a \`package.json\` is a package, a normal TypeScript
project. Its entry file (\`main\` in package.json, usually \`src/index.ts\`) exports the scripts:
every \`defineScript\` it exports (default or named) is one script in the app.

\`\`\`
photo-tools/
  package.json        # name, dependencies, "main": "src/index.ts"
  tsconfig.json
  src/
    index.ts          # export { default } from "./scripts/resize";
                      # export { default as rename } from "./scripts/rename";
    scripts/
      resize.ts       # export default defineScript({ … })
      timer.tsx       # a window's view (React)
    lib/              # shared code
  dist/               # built by the app (windows' views); don't edit
\`\`\`

- A new script usually gets a package of its own; put scripts that belong together in one package.
- Add npm packages with \`bun add <pkg>\` inside the package. The app installs when package.json changes.
- Every package depends on \`"@yenae/script": "file:../.yenae/sdk"\` (the app's SDK).
- Scripts run with Bun from their package folder. The app shows scripts grouped by package.
- **Renaming is safe.** The app shows a script's \`name\` and a package's \`displayName\` (package.json, any
  text; without it, \`name\`), so change those to rename what people see. A script keeps its id, history,
  schedule and settings. That also holds when you rename its file, its export or the package's folder:
  move the folder whole, with its \`.yenae-id\` file, and change one of these at a time. Don't edit or
  copy \`.yenae-id\`.

## Writing a script

Keep scripts minimal: do exactly what the person asked, plus only what the task can't do
without. Don't add extra features, options or settings. People want to press Run and get the
result, so pick sensible values yourself, and only add a form field for something that truly
differs from run to run (like which folder). Every field gets a default that works.

The SDK is eight functions, each taking one options object: \`defineScript\`, \`ask\`, \`show\`,
\`window\`, \`tray\`, \`hotkey\`, \`notify\` and \`clipboard\`. There are no namespaces or builder functions.

\`\`\`ts
import { defineScript, ask, show } from "@yenae/script";
import { homedir } from "node:os";
import { join } from "node:path";

export default defineScript({
  name: "Resize images",
  description: "Shrink every image in a folder.",
  icon: "image", // the tile icon; see the list below
  params: {
    // Only what changes from run to run, each with a default that works.
    source: { type: "folder", label: "Images", default: join(homedir(), "Pictures") },
  },
  // Suggested schedule; the user switches it on in the app.
  // schedule: { every: "10m" }, or at set times: { cron: "0 9 * * 1-5" } (weekdays at 9:00, local time)
  async run({ params: { source } }) {
    const width = 1280; // a sensible fixed choice, not a setting
    console.log("plain output shows live in the app");
    if (!(await ask({ type: "boolean", label: \`Resize images in \${source}?\` }))) return "Cancelled";
    show({ title: "Resized", table: [{ file: "a.png", before: "2 MB", after: "300 KB" }] });
    return "Resized 1 image"; // a returned string, array of rows or object is shown as the result
  },
});
\`\`\`

- Give every script a short \`name\`, a one-line \`description\` and an \`icon\`: the app shows them on its tile.
  Icons: ${ICON_LIST}.
- **Fields** (\`params\` and \`ask\` use the same plain objects):
  \`{ type, label, description, default, optional, placeholder, multiline, options, min, max }\`.
  \`type\` is \`"text"\` (the default), \`"secret"\` (passwords, API keys, tokens: hidden, never kept in run
  history), \`"number"\`, \`"boolean"\`, \`"select"\` (with \`options: ["a", "b"]\` or \`[{ value, label }]\`),
  \`"file"\` or \`"folder"\`. Values are typed from the fields: a select gives the union of its options.
  Params become a form; most scripts need none or one. \`run\` gets one object: \`run({ params })\`, with
  the values under \`params\` (\`params.source\`), so more can be added beside it later.
- Need checks on the values (patterns, lengths, emails…)? \`params\` can be a Zod 4 object instead
  (\`bun add zod\` in the package). The app draws the same form from it and checks values with it:
  \`\`\`ts
  params: z.object({
    folder: z.string().meta({ kind: "folder", title: "Photos" }),   // kind: "folder" | "file" | "secret"
    days: z.number().int().min(1).default(30).meta({ title: "Older than (days)" }),
    email: z.email().optional().describe("Where to send the report"),  // describe() is the hint
  }),
  \`\`\`
- **Ask while running**: \`await ask("Your name?")\` (text), or \`await ask({ type: "select", label: "Size", options: ["S", "M"] })\`.
- **Show results**: \`show("Done")\`, \`show({ markdown: "**Done**" })\`, \`show({ title: "Files", table: rows })\`, \`show({ json: value })\`.
- **Notify**: \`notify("Backup finished")\` or \`notify({ title: "Backup", body: "3 files copied" })\`.
- **Clipboard**: \`const text = await clipboard()\` reads its text (\`""\` when there's none);
  \`await clipboard({ text: "…" })\` copies. Works on every system; don't shell out for it.
- Keep all work inside \`run\`. The app imports the file to read its params, so top-level code runs then too.
- Make scripts work on Windows and Linux (macOS later) when you can. Prefer Bun/Node APIs
  (\`node:fs\`, \`fetch\`, \`Bun.spawn\` with an argument array) over shell commands; build paths
  with \`path.join\` and \`os.homedir()\`/\`os.tmpdir()\`, never hardcoded \`C:\\\\…\` or \`/home/…\`.
  Avoid tools that only one system has (PowerShell, bash, \`open\`, \`xdg-open\`). If something truly
  differs, branch on \`process.platform\`, and if a script can only work on one system, say so in
  its description.

## Windows, tray icons and hotkeys

A script can open its own windows, put an icon in the system tray and listen for global
shortcuts. It keeps running while any of them is open, and ends when the last one closes and
\`run\` has returned. Each returns a handle with \`set(options)\`, \`close()\` and a \`closed\` promise.

\`\`\`ts
import { defineScript, window, tray, hotkey } from "@yenae/script";
import Timer from "./timer"; // the window's React component (timer.tsx, below)

export default defineScript({
  name: "Focus timer",
  icon: "timer",
  async run() {
    let left = 25 * 60;
    let paused = false;
    const win = await window({
      id: "timer",                     // started again, the script updates this window
      view: Timer,                     // the component (or its path "./timer.tsx", or html: "./page.html", or url)
      size: [240, 120], at: "top-right", onTop: true,
      state: { left, paused },         // what the view sees
      api: { pause: () => (paused = !paused) },  // what the view can call; runs here
    });
    const tick = setInterval(() => {
      if (!paused) left--;
      win.set({ state: { left, paused } });   // merged and sent to the view
    }, 1000);
    const icon = await tray({ menu: [{ label: "Show", onClick: () => win.focus() }, { separator: true }, { label: "Quit", onClick: () => win.close() }] });
    const keys = await hotkey({ keys: "Ctrl+Alt+P", onPress: () => (paused = !paused) });
    await win.closed; // the person closed the window (or chose Quit)
    clearInterval(tick);
    icon.close();
    keys.close();
  },
});
\`\`\`

\`\`\`tsx
// timer.tsx: the view. React, the app's theme (Tailwind) and these components are built in; install nothing.
import { useScript, Button, Card } from "@yenae/script/view";

export default function Timer() {
  const { state, api } = useScript<{ left: number; paused: boolean }>();
  const m = Math.floor(state.left / 60), s = String(state.left % 60).padStart(2, "0");
  return (
    <Card className="h-full p-4 flex items-center justify-between">
      <span className="text-4xl tabular-nums">{m}:{s}</span>
      <Button onClick={() => api.pause()}>{state.paused ? "Go" : "Pause"}</Button>
    </Card>
  );
}
\`\`\`

- \`window\` options: \`view\` (a component imported from a .tsx file, or its path) | \`html\` | \`url\`, \`id\` (see below), \`title\`, \`size\`, \`minSize\`,
  \`at\` (\`"center"\`, \`"top-left"\`, \`"top-right"\`, \`"bottom-left"\`, \`"bottom-right"\`, \`"cursor"\` or \`{ x, y }\`),
  \`frame: false\` (no title bar; mark a drag area with \`data-drag\` or \`<DragArea>\`), \`transparent\`, \`onTop\`,
  \`resizable\`, \`skipTaskbar\`, \`visible: false\` (open hidden),
  \`runInBackground: true\` (closing only hides it and the script runs on in the background; the person reopens it from the app), \`theme: false\` (no app styles), \`state\`, \`api\`, \`onClose\`.
- **One window, however often it is started**: give a window an \`id\` (\`window({ id: "weather", … })\`) and the
  script always has just one. If the script is started again (by the person, its schedule or a tool) while that
  window is open, the new run updates it where it is instead of opening another: it sets the new title and \`state\`,
  and its \`api\` answers from then on. For the earlier run the window counts as closed (\`win.closed\` resolves), so
  let it end there. Do this for most windows, like a status, a timer or a list; leave \`id\` out when each run should
  get a window of its own, or put what differs in it (\`id: params.city\`). What the view keeps itself
  (\`useState\`, typed text) stays, so show results from \`state\`. A scheduled run updates it without
  bringing it to the front. In the same run, opening it again (say, from a hotkey) also gives the same window.
- **Changes show while it runs**: save a view (or an html window's files) and its open windows update in place,
  with the script running on. What the view keeps itself (\`useState\`) starts over, so keep what matters in \`state\`.
  If the new version has a mistake, the window keeps the last one and the run's output says why. After a change to
  the script itself (\`run\`, \`api\`, a window's options), a script that has a window, tray icon or hotkey open, or is
  always on, starts again by itself with the same values, and its windows stay where they are. What it kept in variables
  starts over, so save to a file what must last. A script doing a one-off job finishes it first.
- **One window, many places**: the person can move any script's window into the windows panel (a click on
  the app's tray icon), keep it on top of other windows, give it a taskbar button, or open it in a browser on
  their phone or another computer, also while it is open here. Nothing to do for it, but make a view that
  fills its window at any size (\`className="h-full"\`) and also works 360 pixels wide, by touch.
  Keep what matters in the script (\`state\`), not in \`localStorage\`: a browser elsewhere starts without it.
  A \`url\` window opens there as a normal web page; one on \`localhost\` only works on this computer. Kept on top it can shrink to its title, so put what matters there as it
  changes: \`win.set({ title: "24:59", state })\`.
- The handle: \`win.set({...})\`, \`win.focus()\`, \`win.emit(name, data)\`, \`win.on(name, fn)\`, \`win.close()\`, \`win.closed\`.
- In the view, \`useScript()\` gives \`state\`, \`api\` (each call returns a promise of the script's result),
  \`emit(name, data)\`, \`on(name, fn)\` and \`window\` (\`close()\`, \`minimize()\`, \`startDrag()\`).
  Components: \`Button\`, \`Input\`, \`Textarea\`, \`Label\`, \`Select\`, \`Checkbox\`, \`Switch\`, \`Slider\`, \`Progress\`,
  \`Badge\`, \`Separator\`, \`Card\` (+ \`CardHeader\`, \`CardTitle\`, \`CardContent\`, \`CardFooter\`), \`Table\` (+ parts), \`DragArea\`, and \`cn\`.
  Other npm packages a view imports are installed in the package and bundled with it.
- The view runs in a web page: keep Node-only code (fs, child_process…) in the script and reach it through \`api\`.
  A .tsx file without \`defineScript\` is a view file: imported into a script, its exports are only
  references for \`window({ view })\`, so don't call them there.
- The run's output notes what the script opened and closed (windows, tray icon, hotkeys), its notifications
  and clipboard use (how many characters it copied, never the text).
- \`tray({ icon, tooltip, menu, onClick })\`: \`icon\` is a name from the list above or a PNG next to the script;
  it defaults to the script's icon. Menu items are \`{ label, onClick, enabled, checked }\` or \`{ separator: true }\`.
- \`hotkey({ keys: "Ctrl+Shift+Space", onPress })\` works while any program is in front.
- Windows, tray icons and hotkeys need the app: run from the command line, they throw.
  \`clipboard\` and \`notify\` work there too (through the system's own clipboard and the terminal).

## Updating old scripts

Older scripts used an API that is gone. Running one fails with "${OLD_API}". When asked to fix
or update such a script, rewrite it to the API above:

| Old | New |
| --- | --- |
| \`text().label("Name").default("x")\` | \`{ label: "Name", default: "x" }\` |
| \`secret()\`, \`number({ min, max })\`, \`boolean()\` | \`{ type: "secret" }\`, \`{ type: "number", min, max }\`, \`{ type: "boolean" }\` |
| \`select(["a", "b"])\`, \`file()\`, \`folder()\` | \`{ type: "select", options: ["a", "b"] }\`, \`{ type: "file" }\`, \`{ type: "folder" }\` |
| \`.describe("…")\`, \`.optional()\` | \`description: "…"\`, \`optional: true\` |
| \`ask.text("Q")\` | \`ask("Q")\` |
| \`ask.confirm("Q")\` | \`ask({ type: "boolean", label: "Q" })\` |
| \`ask.select("Q", opts)\`, \`ask.file("Q")\`, \`ask.folder("Q")\` | \`ask({ type: "select", label: "Q", options: opts })\`, \`ask({ type: "file", label: "Q" })\`… |
| \`show.text(s)\`, \`show.markdown(md)\`, \`show.table(rows)\` | \`show(s)\`, \`show({ markdown: md })\`, \`show({ table: rows })\` |
| \`run({ name, times })\`, \`run(params, { page })\` | \`run({ params })\` and \`params.name\` (or \`run({ params: { name, times } })\`) |
| \`page.update(state)\` | open a window and \`win.set({ state })\` |
| \`page: { render, width, height, onTop }\` | \`window({ view: "./x.tsx", size: [w, h], onTop })\` in \`run\`; move \`render\` into \`x.tsx\` as a default-export component using \`useScript()\` |
| \`actions: { name: fn }\`, \`call("name", data)\` | \`api: { name: fn }\` on the window, \`useScript().api.name(data)\` in the view |

After updating, remove leftover page setup the script no longer needs (\`src/components/ui\`, shadcn's
\`components.json\`, React and Tailwind dependencies) unless the view still imports them, and run it
through MCP to check it works.

## Tools for agents

The Yenae Script MCP server (see \`.mcp.json\`) can list scripts, run them with params,
answer their questions, read run output and set schedules. After writing a script,
run it through MCP to check it works.
`;

export function ensureWorkspace(workspace: string, mcp: { url: string; token: string }) {
  mkdirSync(join(workspace, ".yenae", "sdk"), { recursive: true });

  // The SDK is copied into the workspace so projects can depend on it without npm.
  const sdkDir = join(workspace, ".yenae", "sdk");
  for (const f of ["index.ts", "view.tsx", "theme.css"]) writeIfChanged(join(sdkDir, f), readFileSync(join(dirname(SDK_SOURCE), f), "utf8"));
  writeIfChanged(
    join(sdkDir, "package.json"),
    JSON.stringify(
      { name: "@yenae/script", version: SDK_VERSION, type: "module", main: "index.ts", types: "index.ts", exports: { ".": "./index.ts", "./view": "./view.tsx", "./theme.css": "./theme.css" } },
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
  "say-hello.ts": `import { defineScript, ask, show } from "@yenae/script";

// A first script: fill in the form, press Run now, then answer its question.
export default defineScript({
  name: "Say hello",
  description: "Try me: fill in your name, press Run now and answer the question.",
  icon: "message",
  params: {
    name: { label: "Your name", default: "friend" },
    times: { type: "number", label: "How many times", min: 1, max: 5, default: 2 },
  },
  async run({ params: { name, times } }) {
    for (let i = 1; i <= times; i++) {
      console.log(\`Hello, \${name}!\`);
      await Bun.sleep(400);
    }
    const colour = await ask({ type: "select", label: "Pick a colour", options: ["Red", "Green", "Blue"] });
    show({ markdown: \`**Nice to meet you, \${name}.** You picked \${colour.toLowerCase()}.\` });
  },
});
`,
  "biggest-files.ts": `import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { defineScript, show } from "@yenae/script";

/** 532 -> "532 B", 48213 -> "47.1 KB", 3e9 -> "2.79 GB". */
const readable = (b: number) =>
  b < 1024 ? \`\${b} B\` : b < 1024 ** 2 ? \`\${(b / 1024).toFixed(1)} KB\` : b < 1024 ** 3 ? \`\${(b / 1024 ** 2).toFixed(1)} MB\` : \`\${(b / 1024 ** 3).toFixed(2)} GB\`;

// Lists the biggest files in a folder, as a table.
export default defineScript({
  name: "Biggest files",
  description: "Shows the 15 biggest files in a folder you choose.",
  icon: "chart",
  params: {
    dir: { type: "folder", label: "Folder to check" },
  },
  async run({ params: { dir } }) {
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
    show({ title: "Biggest files", table: rows });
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

const LEAD_IN = new RegExp(
  [
    /^(?:(?:hi|hello|hey|please|pls|can you|could you|i want you to|i(?:'d| would) like you to)[\s,]+)*/,
    /(?:(?:(?:make|create|write|build|give)(?: me)?|i (?:want|need)|i(?:'d| would) like) (?:an?|the) (?:\w+ )?(?:script|app|tool|program)\b\s*(?:(?:that|which|to|for|where)\b\s*)?(?:(?:can|will|should)\s+)?)?/,
  ]
    .map((r) => r.source)
    .join(""),
  "i",
);
const DANGLING = /^(?:a|an|the|my|your|and|or|but|to|of|in|on|at|for|from|with|by|as|into|every|each|all|that|which|then|when|if|it|is)$/i;

/** A short working name for a script, cut from what it was asked to do. */
export function nameFromPrompt(prompt: string): string {
  const text = prompt.trim().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ");
  const asked = text.replace(LEAD_IN, "") || text;
  const phrase = asked.replace(/https?:\/\/(?:www\.)?([^\s/?#]+)\S*/gi, "$1").split(/[.!?;:,](?:\s|$)|[()\n]/)[0]!;
  const words: string[] = [];
  for (const word of phrase.split(" ").map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")).filter(Boolean)) {
    if (words.length === 6 || [...words, word].join(" ").length > 40) break;
    words.push(word);
  }
  while (words.length > 1 && DANGLING.test(words.at(-1)!)) words.pop();
  // Text without spaces (or one very long word) is cut by length instead.
  const name = words.join(" ") || [...phrase.replace(/^[^\p{L}\p{N}]+/u, "")].slice(0, 20).join("");
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : "New script";
}

/** A new script in a package of its own, named after its prompt (a number is added if the name is taken). Returns its id. */
export function createPackage(workspace: string, prompt: string): string {
  const name = nameFromPrompt(prompt);
  const base = slugify(name) || "new-script";
  let slug = base;
  for (let n = 2; existsSync(insideWorkspace(workspace, slug)); n++) slug = `${base}-${n}`;
  writePackage(workspace, slug, [{ exportAs: "default", file: `${slug}.ts`, body: scriptTemplate(name, prompt.trim()) }]);
  return slug;
}

export function scriptTemplate(name: string, description: string) {
  return `import { defineScript, show } from "@yenae/script";

export default defineScript({
  name: ${JSON.stringify(name)},
  description: ${JSON.stringify(description)},
  async run() {
    show("Hello");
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
