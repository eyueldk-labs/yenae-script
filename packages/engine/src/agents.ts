import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { RunEvent } from "./db";

/**
 * Coding agents installed on the person's computer that can write or change a script.
 * Yenae Script has no agent of its own: it runs theirs headless (no terminal window) in
 * the scripts folder, and turns what the agent reports into a run's live output.
 */
export interface Agent {
  id: string;
  /** "Claude Code" */
  name: string;
  /** "Claude": the assistant, in sentences like "Claude is writing it". */
  short: string;
  bin: string;
  /** Command-line arguments; `task` is a short instruction pointing at the task file. */
  args(task: string, ctx: AgentContext): string[];
  /** Continues an earlier session itself (else a chat sends a recap). */
  resumes?: boolean;
  /** Whether the full prompt goes in on stdin (more robust than an argument). */
  stdin?: boolean;
  /**
   * Takes more messages while it works (stdin stays open, one JSON message per line), so the
   * person can steer it without stopping it. Others are stopped and continued instead.
   */
  live?: boolean;
  /** Turns one line of the agent's output into run events. */
  parse(line: string, state: ParseState): RunEvent[];
  /** The models it offers; the first time, asked of the agent itself where it can say. */
  models(bin: string): Promise<Model[]>;
  /** Effort levels for a model the list doesn't know (or the agent's default model). */
  efforts: string[];
  /** Run once before starting it. */
  prepare?(bin: string, workspace: string): void;
}

export interface AgentContext {
  workspace: string;
  mcpConfig: string;
  resume?: string;
  /** Unset: the agent's own default. */
  model?: string;
  effort?: string;
}

/** A model to pick, and the effort levels it takes (none: it has no setting). */
export interface Model {
  id: string;
  name: string;
  efforts: string[];
}

/** Who does the work: an agent, and optionally its model and effort (else its own defaults). */
export interface AgentPick {
  harness: string;
  model?: string;
  effort?: string;
}

/** Agents that stream their reply in pieces: what's collected so far comes out as one message. */
export function flushText(st: ParseState): RunEvent[] {
  const t = st.buf?.trim();
  st.buf = "";
  if (!t) return [];
  st.lastText = t;
  return [said(t)];
}

export interface ParseState {
  /** Reply text streamed in pieces, not shown yet. */
  buf?: string;
  /** The last thing the agent said, so its final summary isn't shown twice. */
  lastText?: string;
  /** Set when the agent reports it finished, and whether that was an error. */
  result?: { ok: boolean; text: string };
  /** Tool calls waiting for their result: id -> tool name. */
  tools?: Record<string, string>;
  /** The agent's session id, to resume the conversation later. */
  session?: string;
}

const now = () => Date.now();
const step = (text: string): RunEvent => ({ t: "sys", text, at: now() });
const said = (markdown: string): RunEvent => ({ t: "show", item: { kind: "markdown", markdown }, at: now() });

/** What a tool printed or changed, shortened to its last lines so the panel stays readable. */
export function detail(text: unknown, lines = 14, chars = 1500): RunEvent[] {
  let t = typeof text === "string" ? text : Array.isArray(text) ? text.map((c: any) => (typeof c === "string" ? c : (c?.text ?? ""))).join("\n") : "";
  t = t.replace(/\r/g, "").replace(/\n+$/, "");
  if (!t.trim()) return [];
  let ls = t.split("\n");
  const cut = ls.length > lines;
  if (cut) ls = ls.slice(-lines);
  let out = ls.join("\n");
  if (out.length > chars) out = out.slice(-chars);
  return [{ t: "out", text: (cut || out.length < t.length ? "…\n" : "") + out + "\n", at: now() }];
}

/** The change an edit makes, as "- old / + new" lines. */
function editDetail(input: any): RunEvent[] {
  const edits: { old_string?: string; new_string?: string }[] = Array.isArray(input?.edits) ? input.edits : [input ?? {}];
  const lines: string[] = [];
  for (const e of edits) {
    for (const l of String(e.old_string ?? "").split("\n")) if (l.trim()) lines.push(`- ${l}`);
    for (const l of String(e.new_string ?? "").split("\n")) if (l.trim()) lines.push(`+ ${l}`);
  }
  return lines.length ? detail(lines.slice(0, 40).join("\n"), 20) : [];
}

/** "Editing say-hello.ts", "Trying the script": what a tool call means, in a few words. */
function describeTool(name: string, input: any): string | null {
  const file = typeof input?.file_path === "string" ? basename(input.file_path) : typeof input?.path === "string" ? basename(input.path) : "";
  if (/^(Write)$/i.test(name)) return file ? `Writing ${file}` : "Writing a file";
  if (/^(Edit|MultiEdit|apply_patch|replace|search_replace|edit_file|write_file)$/i.test(name)) return file ? `Editing ${file}` : "Editing";
  if (/^(Read|read_file|view)$/i.test(name)) return file ? `Reading ${file}` : "Reading";
  if (/^(Glob|Grep|LS|list_directory|list_dir|glob|grep|search_file_content)$/i.test(name)) return "Looking around the scripts folder";
  if (/^(Bash|shell|run_shell_command|run_terminal_cmd|exec_command)$/i.test(name)) {
    const c = String(input?.description ?? input?.command ?? "").split("\n")[0]!.slice(0, 80);
    return c ? `Running: ${c}` : "Running a command";
  }
  if (/ask_person|AskUserQuestion/.test(name)) return null; // the question itself shows
  if (/run_script/.test(name)) return "Trying the script";
  if (/get_run|answer_question|stop_run/.test(name)) return "Checking the result";
  if (/TodoWrite|ToolSearch|thinking/i.test(name)) return null;
  if (/WebFetch|web_fetch|fetch/i.test(name)) return "Reading a web page";
  if (/WebSearch|web_search|google_web_search/i.test(name)) return "Searching the web";
  return name ? `Using ${name.replace(/^mcp__[^_]+(?:-[^_]+)*__/, "").replace(/_/g, " ")}` : null;
}

/** Claude Code: `claude -p --output-format stream-json`. */
function parseClaude(line: string, st: ParseState): RunEvent[] {
  let d: any;
  try {
    d = JSON.parse(line);
  } catch {
    return [];
  }
  const out: RunEvent[] = [];
  if (typeof d.session_id === "string") st.session = d.session_id;
  if (d.type === "assistant") {
    for (const c of d.message?.content ?? []) {
      if (c.type === "text" && c.text?.trim()) {
        st.lastText = c.text.trim();
        out.push(said(st.lastText!));
      } else if (c.type === "tool_use") {
        const name = String(c.name ?? "").replace(/^mcp__[^_]+(?:-[^_]+)*__/, "");
        const s = describeTool(name, c.input);
        if (s) out.push(step(s));
        if (/^(Edit|MultiEdit|search_replace)$/.test(name)) out.push(...editDetail(c.input));
        else if (name === "Write") out.push(...detail(c.input?.content, 10));
        if (c.id) (st.tools ??= {})[c.id] = name;
      }
    }
  } else if (d.type === "user") {
    // Results of its tool calls: show what commands and script runs printed.
    for (const c of d.message?.content ?? []) {
      if (c.type !== "tool_result") continue;
      const name = st.tools?.[c.tool_use_id] ?? "";
      delete st.tools?.[c.tool_use_id];
      if (/^(Bash|run_terminal_cmd|run_script|get_run)$/.test(name) || c.is_error) out.push(...detail(c.content));
    }
  } else if (d.type === "result") {
    const text = String(d.result ?? "").trim();
    st.result = { ok: !d.is_error && d.subtype === "success", text };
    if (text && text !== st.lastText) out.push(said(text));
    // Tools it wasn't allowed to use, in words: nobody can approve them in the background.
    const denied = [...new Set((d.permission_denials ?? []).map((x: any) => String(x?.tool_name ?? "").replace(/^mcp__[^_]+(?:-[^_]+)*__/, "").replace(/_/g, " ")).filter(Boolean))];
    if (denied.length) out.push(step(`Not allowed here: ${denied.join(", ")}`));
  }
  return out;
}

const json = (line: string): any => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};
const toolStep = (name: string, input: any) => {
  const s = describeTool(name, input);
  return s ? [step(s)] : [];
};

/** Codex: `codex exec --json` (thread/turn/item events). */
function parseCodex(line: string, st: ParseState): RunEvent[] {
  const d = json(line);
  if (!d) return [];
  if (d.type === "thread.started" && typeof d.thread_id === "string") st.session = d.thread_id;
  const it = d.item ?? {};
  if (d.type === "item.started" || d.type === "item.completed") {
    if (it.type === "agent_message" && d.type === "item.completed" && it.text?.trim()) {
      st.lastText = it.text.trim();
      return [said(st.lastText!)];
    }
    if (d.type === "item.completed") {
      if (it.type === "command_execution") return detail(it.aggregated_output);
      if (it.type === "mcp_tool_call") return detail(it.result?.content ?? it.error?.message);
      if (it.type === "reasoning" && it.text?.trim()) return [step(String(it.text).trim().split("\n")[0]!.replace(/\*\*/g, "").slice(0, 140))];
      return [];
    }
    if (it.type === "command_execution") return toolStep("Bash", { command: it.command });
    if (it.type === "file_change") return [step(it.changes?.length === 1 && it.changes[0]?.path ? `Editing ${basename(it.changes[0].path)}` : `Editing ${it.changes?.length ?? ""} files`.replace("  ", " "))];
    if (it.type === "mcp_tool_call") return toolStep(String(it.tool ?? ""), it.arguments);
  }
  if (d.type === "turn.completed") st.result = { ok: true, text: "" };
  if (d.type === "turn.failed" || d.type === "error") st.result = { ok: false, text: String(d.error?.message ?? d.message ?? "") };
  return [];
}

/** OpenCode: `opencode run --format json` (step/text/tool_use parts). */
function parseOpenCode(line: string, st: ParseState): RunEvent[] {
  const d = json(line);
  if (!d) return [];
  const sid = d.sessionID ?? d.part?.sessionID;
  if (typeof sid === "string") st.session = sid;
  if (d.type === "text") {
    st.buf = (st.buf ?? "") + String(d.part?.text ?? "");
    return [];
  }
  const out = flushText(st);
  if (d.type === "tool_use") {
    const tool = String(d.part?.tool ?? "");
    const state = d.part?.state ?? {};
    // One step per tool call, however often it's reported; what it printed once it's done.
    const id = String(d.part?.callID ?? d.part?.id ?? "");
    st.tools ??= {};
    if (!id || !(id in st.tools)) {
      if (id) st.tools[id] = tool;
      out.push(...toolStep(tool, state.input));
      if (/^(edit)$/i.test(tool)) out.push(...editDetail({ old_string: state.input?.oldString, new_string: state.input?.newString }));
    }
    if ((state.status === "completed" && /bash|run_script|get_run/i.test(tool)) || state.status === "error") out.push(...detail(state.output ?? state.error));
  }
  if (d.type === "error") st.result = { ok: false, text: String(d.error?.message ?? d.error?.data?.message ?? "") };
  return out;
}


/** T3 Code: `t3 thread start|send … --wait --json` prints one result at the end. */
function parseT3(line: string, st: ParseState): RunEvent[] {
  const d = json(line);
  if (!d || typeof d.threadId !== "string") return [];
  st.session = d.threadId;
  if (d.status === "failed" || d.error) {
    st.result = { ok: false, text: String(d.error ?? "It stopped with an error.") };
    return [];
  }
  const reply = String(d.reply ?? "").trim();
  st.result = { ok: true, text: reply };
  if (!reply) return [];
  st.lastText = reply;
  return [said(reply)];
}

/** A message for an agent that takes them while it works (Claude Code's stream-json input). */
export const userMessage = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: "default" }) + "\n";

/** npm installs a .cmd shim on Windows, which only cmd.exe can start. */
const commandLine = (bin: string, args: string[]) => (/\.(cmd|bat)$/i.test(bin) ? ["cmd.exe", "/d", "/c", bin, ...args] : [bin, ...args]);

/** What a quick command prints, or "" if it fails or takes too long. */
async function capture(bin: string, args: string[], ms = 10_000): Promise<string> {
  try {
    const p = Bun.spawn(commandLine(bin, args), { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true, env: { ...process.env, NO_COLOR: "1" } } as any);
    const timer = setTimeout(() => p.kill(), ms);
    const out = await new Response(p.stdout as any).text();
    clearTimeout(timer);
    return (await p.exited) === 0 ? out : "";
  } catch {
    return "";
  }
}

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** Claude Code's aliases always mean the newest model of each kind. */
const CLAUDE_MODELS: Model[] = [
  { id: "fable", name: "Fable", efforts: EFFORTS },
  { id: "opus", name: "Opus", efforts: EFFORTS },
  { id: "sonnet", name: "Sonnet", efforts: EFFORTS },
  { id: "haiku", name: "Haiku", efforts: [] },
];

/** Codex's own catalog (`codex debug models`): the models it lists, with their effort levels. */
async function codexModels(bin: string): Promise<Model[]> {
  for (const args of [["debug", "models"], ["debug", "models", "--bundled"]]) {
    try {
      const d = JSON.parse(await capture(bin, args));
      const list: Model[] = (d.models ?? d)
        .filter((m: any) => m?.slug && (m.visibility ?? "list") === "list")
        .map((m: any) => ({ id: String(m.slug), name: String(m.display_name ?? m.slug), efforts: (m.supported_reasoning_levels ?? []).map((e: any) => String(e.effort ?? e)).filter(Boolean) }));
      if (list.length) return list;
    } catch {}
  }
  return [];
}

/** OpenCode lists the models of the providers you've set up, as provider/model. */
async function openCodeModels(bin: string): Promise<Model[]> {
  const out = await capture(bin, ["models"], 20_000);
  return [...new Set(out.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[\w.-]+\/\S+$/.test(l)))].map((id) => ({ id, name: id, efforts: OPENCODE_VARIANTS }));
}
const OPENCODE_VARIANTS = ["minimal", "low", "medium", "high", "max"];

const GROK_EFFORTS = ["low", "medium", "high", "xhigh"];
async function grokModels(bin: string): Promise<Model[]> {
  const ids = [...new Set((await capture(bin, ["models", "--no-auto-update"])).match(/\bgrok-[\w.-]*\w/g) ?? [])];
  return (ids.length ? ids : ["grok-4.5", "grok-4.6"]).map((id) => ({ id, name: id, efforts: GROK_EFFORTS }));
}

/** T3 Code runs other agents: its models are "provider/model", with that provider's effort option. */
const T3_EFFORT_OPTION: Record<string, string> = { claudeAgent: "effort", codex: "reasoningEffort" };
async function t3Models(): Promise<Model[]> {
  const codex = Bun.which("codex", { PATH: process.env.PATH });
  return [
    ...CLAUDE_MODELS.map((m) => ({ ...m, id: `claudeAgent/${m.id}`, name: `Claude ${m.name}` })),
    ...(codex ? await codexModels(codex) : []).map((m) => ({ ...m, id: `codex/${m.id}`, name: `Codex ${m.name}` })),
  ];
}

export const AGENTS: Agent[] = [
  {
    id: "claude",
    name: "Claude Code",
    short: "Claude",
    bin: "claude",
    stdin: true,
    live: true,
    resumes: true,
    args: (_task, { mcpConfig, resume, model, effort }) => [
      ...(resume ? ["--resume", resume] : []),
      ...(model ? ["--model", model] : []),
      ...(effort ? ["--effort", effort] : []),
      "-p",
      // Messages in and out as JSON lines: what the person adds while it works goes straight in.
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      // Edits in the scripts folder go ahead without asking; commands are limited to Bun.
      "--permission-mode",
      "acceptEdits",
      "--allowedTools",
      "Read,Write,Edit,MultiEdit,Glob,Grep,Bash(bun:*),Bash(bunx:*),mcp__yenae-script",
      // Only the app's own tools (to run the script it wrote and check the result): the
      // person's other MCP servers would ask for permission nobody is there to give.
      "--mcp-config",
      mcpConfig,
      "--strict-mcp-config",
      // Its own question box can't be answered in the background; ask_person goes to the app.
      "--disallowedTools",
      "AskUserQuestion",
    ],
    parse: parseClaude,
    models: async () => CLAUDE_MODELS,
    efforts: EFFORTS,
  },
  {
    id: "codex",
    name: "Codex",
    short: "Codex",
    bin: "codex",
    resumes: true,
    // `exec` never asks; the sandbox lets it write in the scripts folder only.
    args: (task, { workspace, resume, model, effort }) => [
      "exec",
      "--json",
      "--sandbox",
      "workspace-write",
      "--skip-git-repo-check",
      "-C",
      workspace,
      ...(model ? ["-m", model] : []),
      ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : []),
      ...(resume ? ["resume", resume] : []),
      task,
    ],
    parse: parseCodex,
    models: codexModels,
    efforts: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "grok",
    name: "Grok Build",
    short: "Grok",
    bin: "grok",
    resumes: true,
    // Its Claude-style stream (streaming-messages-json) reads like Claude Code's. It loads the
    // scripts folder's .mcp.json itself. Edits go ahead; commands are limited to Bun, as for Claude.
    args: (task, { workspace, resume, model, effort }) => [
      ...(resume ? ["-r", resume] : []),
      "-p",
      task,
      "--cwd",
      workspace,
      "--output-format",
      "streaming-messages-json",
      ...(model ? ["-m", model] : []),
      ...(effort ? ["--effort", effort] : []),
      "--permission-mode",
      "acceptEdits",
      "--allow",
      "Bash(bun:*)",
      "--allow",
      "Bash(bunx:*)",
      "--allow",
      "MCPTool",
      "--no-auto-update",
    ],
    parse: parseClaude,
    models: grokModels,
    efforts: GROK_EFFORTS,
  },
  {
    id: "opencode",
    name: "OpenCode",
    short: "OpenCode",
    bin: "opencode",
    resumes: true,
    // --auto approves its own requests; without it they are refused when nobody can answer.
    args: (task, { resume, model, effort }) => ["run", "--format", "json", "--auto", ...(resume ? ["--session", resume] : []), ...(model ? ["-m", model] : []), ...(effort ? ["--variant", effort] : []), task],
    parse: parseOpenCode,
    models: openCodeModels,
    efforts: OPENCODE_VARIANTS,
  },
  {
    id: "t3",
    name: "T3 Code",
    short: "T3 Code",
    bin: "t3",
    stdin: true,
    resumes: true,
    // T3 Code runs the work on its own server (it has to be open) as one of its threads, so
    // it shows there too. It needs a model: the first on the list unless one was picked.
    args: (_task, { workspace, resume, model, effort }) => {
      if (resume) return ["thread", "send", resume, "-", "--wait", "--json"];
      const [provider, id] = splitOnce(model ?? `claudeAgent/${CLAUDE_MODELS[1]!.id}`);
      const option = effort && T3_EFFORT_OPTION[provider];
      return ["thread", "start", workspace, "-", "--title", "Yenae Script", "--provider", provider, "--model", id, ...(option ? ["--option", `${option}=${effort}`] : []), "--wait", "--json"];
    },
    parse: parseT3,
    models: t3Models,
    efforts: EFFORTS,
    // The scripts folder has to be one of its projects; adding it again just fails.
    prepare: (bin, workspace) => {
      Bun.spawnSync(commandLine(bin, ["project", "add", workspace, "--title", "Yenae Script"]), { stdout: "ignore", stderr: "ignore", windowsHide: true } as any);
    },
  },
];

const splitOnce = (s: string): [string, string] => {
  const i = s.indexOf("/");
  return i < 0 ? ["claudeAgent", s] : [s.slice(0, i), s.slice(i + 1)];
};

const which = (bin: string) => Bun.which(bin, { PATH: process.env.PATH });

export function detectAgents() {
  return AGENTS.filter((a) => which(a.bin)).map(({ id, name, short, efforts }) => ({ id, name, short, efforts, needsModel: id === "t3" }));
}

const modelCache = new Map<string, { at: number; list: Promise<Model[]> }>();

/** The models an agent offers (asked of it at most every 10 minutes). */
export function agentModels(agentId: string): Promise<Model[]> {
  const a = AGENTS.find((x) => x.id === agentId);
  const bin = a && which(a.bin);
  if (!a || !bin) return Promise.resolve([]);
  const hit = modelCache.get(agentId);
  if (hit && Date.now() - hit.at < 600_000) return hit.list;
  const list = a.models(bin).catch(() => []);
  modelCache.set(agentId, { at: Date.now(), list });
  return list;
}

/** Reads who should do the work from a request: a pick, or (as before) just the agent's id. */
export function parsePick(v: unknown): AgentPick {
  const p: any = typeof v === "string" ? { harness: v } : v;
  if (!p || typeof p.harness !== "string") throw new Error("Pick who should do it.");
  const word = (x: unknown) => (typeof x === "string" && /^[\w.:/@\[\]-]{1,120}$/.test(x) ? x : undefined);
  return { harness: p.harness, model: word(p.model), effort: word(p.effort) };
}

/**
 * Writes the task to `.yenae/tasks/` (so it never has to survive shell quoting) and returns
 * the command to run, the text for stdin, and the short instruction.
 */
export function agentCommand(pick: AgentPick, workspace: string, prompt: string, resume?: string) {
  const a = AGENTS.find((x) => x.id === pick.harness);
  const bin = a && which(a.bin);
  if (!a || !bin) throw new Error(`${a?.name ?? pick.harness} isn't installed, or isn't on this computer's PATH.`);
  a.prepare?.(bin, workspace);
  const dir = join(workspace, ".yenae", "tasks");
  mkdirSync(dir, { recursive: true });
  const name = `task-${new Date().toISOString().replace(/[:.]/g, "-")}.md`;
  writeFileSync(join(dir, name), prompt);
  const task = `Read .yenae/tasks/${name} and do what it asks.`;
  const args = a.args(task, { workspace, mcpConfig: join(workspace, ".mcp.json"), resume: a.resumes ? resume : undefined, model: pick.model, effort: pick.effort });
  // The arguments are plain words and flags (the task itself is in the file or on stdin),
  // so going through cmd.exe for a .cmd shim is safe.
  return { agent: a, argv: commandLine(bin, args), stdin: a.stdin ? prompt : undefined };
}
