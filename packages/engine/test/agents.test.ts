import { expect, test } from "bun:test";
import { AGENTS, type ParseState, parsePick } from "../src/agents";

const claude = AGENTS.find((a) => a.id === "claude")!;

test("Claude's edits and command output show in the run", () => {
  const st: ParseState = {};
  const lines = [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: "/w/a.ts", old_string: "const x = 1;", new_string: "const x = 2;" } }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "bun scripts/a.ts" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "hello\nworld" }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t3", name: "mcp__yenae-script__whatever_tool", input: {} }] } },
  ];
  const ev = lines.flatMap((l) => claude.parse(JSON.stringify(l), st));
  const text = ev.map((e: any) => `${e.t}:${e.text ?? ""}`);
  expect(text).toEqual([
    "sys:Editing a.ts",
    "out:- const x = 1;\n+ const x = 2;\n",
    "sys:Running: bun scripts/a.ts",
    "out:hello\nworld\n",
    "sys:Using whatever tool",
  ]);
});

test("tools Claude wasn't allowed to use are said in words", () => {
  const ev = claude.parse(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done.", permission_denials: [{ tool_name: "mcp__chrome-devtools__new_page" }] }), {});
  expect(ev.map((e: any) => e.text ?? e.item?.markdown)).toEqual(["Done.", "Not allowed here: new page"]);
});

test("the agents only load the app's own MCP server", () => {
  const ctx = { workspace: "/w", mcpConfig: "/w/.mcp.json" };
  expect(claude.args("t", ctx)).toContain("--strict-mcp-config");
});

const agent = (id: string) => AGENTS.find((a) => a.id === id)!;
const ctx = { workspace: "/w", mcpConfig: "/w/.mcp.json" };

test("Gemini CLI is no longer offered", () => {
  expect(AGENTS.map((a) => a.id)).not.toContain("gemini");
});

test("a picked model and effort reach each agent's command line; none leaves its defaults", () => {
  const pick = { ...ctx, model: "m1", effort: "high" };
  expect(agent("claude").args("t", pick).join(" ")).toContain("--model m1 --effort high");
  expect(agent("codex").args("t", pick).join(" ")).toContain('-m m1 -c model_reasoning_effort="high"');
  expect(agent("grok").args("t", pick).join(" ")).toContain("-m m1 --effort high");
  expect(agent("opencode").args("t", pick).join(" ")).toContain("-m m1 --variant high");
  for (const a of AGENTS.filter((a) => a.id !== "t3")) expect(a.args("t", ctx).join(" ")).not.toMatch(/--model|--effort|--variant| -m |reasoning_effort/);
});

test("T3 Code gets the provider, model and that provider's effort option", () => {
  const t3 = agent("t3");
  expect(t3.args("t", { ...ctx, model: "codex/gpt-5.5", effort: "low" }).join(" ")).toContain("--provider codex --model gpt-5.5 --option reasoningEffort=low");
  expect(t3.args("t", { ...ctx, model: "claudeAgent/opus", effort: "max" }).join(" ")).toContain("--provider claudeAgent --model opus --option effort=max");
  // It needs a model, so one is always passed; a follow-up goes to the same thread.
  expect(t3.args("t", ctx)).toContain("--model");
  expect(t3.args("t", { ...ctx, resume: "mcp:1" }).slice(0, 3)).toEqual(["thread", "send", "mcp:1"]);
});

test("T3 Code's result: its reply, or its error, and the thread to continue", () => {
  const t3 = agent("t3");
  const st: ParseState = {};
  const ok = t3.parse(JSON.stringify({ threadId: "mcp:1", status: "completed", reply: "Done, it renames the files.", error: null }), st);
  expect(ok.map((e: any) => e.item?.markdown)).toEqual(["Done, it renames the files."]);
  expect(st).toMatchObject({ session: "mcp:1", result: { ok: true } });
  const bad: ParseState = {};
  t3.parse(JSON.stringify({ threadId: "mcp:2", status: "failed", reply: null, error: "Claude could not authenticate." }), bad);
  expect(bad.result).toEqual({ ok: false, text: "Claude could not authenticate." });
  expect(t3.parse("Thread mcp:2 stopped with status failed", {})).toEqual([]);
});

test("Grok Build's Claude-style stream shows its steps, output and reply", () => {
  const st: ParseState = {};
  const lines = [
    { type: "system", subtype: "init", session_id: "g1", model: "grok-4.6" },
    { type: "assistant", message: { content: [{ type: "text", text: "Let me look." }, { type: "tool_use", id: "c1", name: "run_terminal_cmd", input: { command: "bun src/index.ts" } }] }, session_id: "g1" },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c1", content: "ok", is_error: false }] }, session_id: "g1" },
    { type: "result", subtype: "success", is_error: false, result: "It works now.", session_id: "g1" },
  ];
  const ev = lines.flatMap((l) => agent("grok").parse(JSON.stringify(l), st));
  expect(ev.map((e: any) => `${e.t}:${e.text ?? e.item?.markdown}`)).toEqual(["show:Let me look.", "sys:Running: bun src/index.ts", "out:ok\n", "show:It works now."]);
  expect(st).toMatchObject({ session: "g1", result: { ok: true } });
});

test("a pick is read from a request, and odd values are dropped", () => {
  expect(parsePick("codex")).toEqual({ harness: "codex", model: undefined, effort: undefined });
  expect(parsePick({ harness: "grok", model: "grok-4.6", effort: "high" })).toEqual({ harness: "grok", model: "grok-4.6", effort: "high" });
  expect(parsePick({ harness: "claude", model: "opus; rm -rf /" }).model).toBeUndefined();
  expect(() => parsePick({})).toThrow();
});

test("Codex and OpenCode continue a session: its id comes from their output, and goes back on the command line", () => {
  const st: any = {};
  agent("codex").parse(JSON.stringify({ type: "thread.started", thread_id: "th-9" }), st);
  expect(st.session).toBe("th-9");
  expect(agent("codex").args("t", { ...ctx, resume: "th-9" }).slice(-3)).toEqual(["resume", "th-9", "t"]);
  const oc: any = {};
  agent("opencode").parse(JSON.stringify({ type: "step_start", sessionID: "ses_1", part: {} }), oc);
  expect(oc.session).toBe("ses_1");
  expect(agent("opencode").args("t", { ...ctx, resume: "ses_1" }).join(" ")).toContain("--session ses_1");
});
