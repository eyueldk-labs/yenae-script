import type { Engine } from "./engine";
import { parsePick } from "./agents";
import { deviceId, runId } from "./ids";

export class NotFound extends Error {
  constructor() {
    super("Not found");
  }
}

export interface ApiRequest {
  method: string;
  url: URL;
  body: any;
  /** It comes from another device. */
  away?: boolean;
}

/** Reads a request for the API (an empty body when it has none). */
export async function apiRequest(req: Request, url: URL): Promise<ApiRequest> {
  return { method: req.method, url, body: req.method === "POST" ? await req.json().catch(() => ({})) : {} };
}

/** Answers one API request from the app's window, or from another device (gate.ts). Throws a plain error to show. */
export async function callApi(engine: Engine, { method, url, body, away }: ApiRequest): Promise<unknown> {
  const path = url.pathname;
  const q = (k: string) => url.searchParams.get(k) ?? undefined;
    switch (path) {
      case "/api/state":
        await engine.scanning;
        return engine.state();
      case "/api/ai":
        return engine.aiClients();
      case "/api/ai/connect":
        return engine.connectAiClient(body.id);
      case "/api/remote":
        if (method === "POST") engine.remote.set(!!body.on);
        return engine.remote.info();
      case "/api/remote/open":
        engine.remote.openPage();
        return { ok: true };
      case "/api/remote/invite":
        return engine.remote.invite();
      case "/api/remote/cancel-invite":
        engine.remote.cancelInvite();
        return engine.remote.info();
      case "/api/remote/remove":
        engine.remote.remove(deviceId(body.device));
        return engine.remote.info();
      case "/api/remote/sign-out":
        await engine.remote.signOut();
        return engine.remote.info();
      case "/api/busy":
        return engine.busy();
      case "/api/handover":
        await engine.handOver(body.windows);
        return { ok: true };
      case "/api/rescan":
        await engine.rescan();
        return engine.state();
      case "/api/run":
        await engine.scanning;
        return { id: engine.run(body.script, body.params ?? {}, "manual", away).id };
      case "/api/runs":
        return engine.store.listRuns(q("script"), Number(q("limit") ?? 50));
      case "/api/run/get": {
        const run = engine.runs.get(runId(q("id")));
        if (!run) throw new NotFound();
        return run;
      }
      case "/api/window/show":
        engine.ui.show(String(body.label ?? ""));
        return { ok: true };
      case "/api/run/stop":
        engine.runs.stop(runId(body.run));
        return { ok: true };
      case "/api/run/restart":
        return { id: (await engine.restart(runId(body.run), away)).id };
      case "/api/run/say":
        engine.runs.say(runId(body.run), String(body.message ?? ""));
        return { ok: true };
      case "/api/run/continue":
        return { run: engine.continueAgent(runId(body.run), parsePick(body.harness)) };
      case "/api/run/answer":
        engine.runs.answer(runId(body.run), body.id, body.value);
        return { ok: true };
      case "/api/chat":
        if (method === "POST") return engine.chat(parsePick(body.harness), String(body.message ?? ""), body.conversation ? runId(body.conversation) : undefined);
        return engine.chats();
      case "/api/agent-models":
        return await engine.agentModels(q("harness") ?? "");
      case "/api/update-scripts":
        return engine.updateScripts(parsePick(body.harness));
      case "/api/presets":
        return { presets: engine.setPresets(body.script, body.presets) };
      case "/api/startup":
        engine.setStartup(body.script, !!body.on, body.params ?? {});
        return { ok: true };
      case "/api/always-on":
        engine.setAlwaysOn(body.script, !!body.on, body.params ?? {});
        return { ok: true };
      case "/api/schedule":
        return engine.setSchedule(body.script, body.every, body.params ?? {}, !!body.enabled);
      case "/api/settings":
        engine.saveSettings({ workspace: body.workspace });
        await engine.scanning;
        return engine.state();
      case "/api/script":
        return await engine.newScript(String(body.prompt ?? ""), body.harness ? parsePick(body.harness) : undefined);
      case "/api/script/files":
        return engine.packageFiles(q("id") ?? "");
      case "/api/script/file":
        if (method === "POST") return await engine.writeFile(body.script, String(body.path ?? ""), String(body.text ?? ""));
        return engine.readFile(q("id") ?? "", q("path") ?? "");
      case "/api/script/rename":
        await engine.renameScript(body.script, body.name);
        return { ok: true };
      case "/api/package/rename":
        await engine.renamePackage(body.package, body.name);
        return { ok: true };
      case "/api/script/delete":
        return { trash: await engine.deleteScript(body.script) };
      case "/api/script/restore":
        return { id: await engine.restoreScript(body.trash) };
      case "/api/edit-with":
        return { run: engine.editWith(body.script, parsePick(body.harness), body.instructions ?? "") };
      case "/api/open":
        return engine.open(body.script);
      case "/api/script/path":
        return { path: engine.scriptPath(body.script) };
      default:
        throw new NotFound();
    }
}
