import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChevronDown } from "lucide-react";
import type { AgentModel, AgentPick, Api, Harness } from "./api";
import { holdModal } from "./Dialogs";
import { store } from "./store";

/**
 * Who does the work: an agent (harness), then its model, then how hard it thinks (effort).
 * "Default" leaves the agent's own setting. The choice is remembered on this computer, with
 * the model and effort last used for each agent, and shared by every box that asks an agent.
 */
interface Saved {
  harness?: string;
  by: Record<string, { model?: string; effort?: string }>;
}

const KEY = "agentPick";
/** The agent remembered before models could be picked (a plain id). */
const older = () => {
  try {
    return localStorage.getItem("harness") ?? undefined;
  } catch {
    return undefined;
  }
};
let saved: Saved = store.get<Saved>(KEY, { harness: older(), by: {} });
const listeners = new Set<() => void>();
const subscribe = (f: () => void) => (listeners.add(f), () => listeners.delete(f));

export function rememberPick(pick: AgentPick) {
  saved = { harness: pick.harness, by: { ...saved.by, [pick.harness]: { model: pick.model, effort: pick.effort } } };
  store.set(KEY, saved);
  listeners.forEach((f) => f());
}

/** The pick for an agent: what was last used with it. */
const pickFor = (harness: string): AgentPick => ({ harness, ...saved.by[harness] });

/** The remembered pick among the agents installed (else the first), or null with none. */
export function savedPick(harnesses: Harness[]): AgentPick | null {
  const h = harnesses.find((x) => x.id === saved.harness) ?? harnesses[0];
  return h ? pickFor(h.id) : null;
}

/** The remembered pick, kept in step across the app; `set` remembers a new one. */
export function usePick(harnesses: Harness[]) {
  useSyncExternalStore(subscribe, () => saved);
  const pick = savedPick(harnesses);
  const harness = pick ? harnesses.find((h) => h.id === pick.harness)! : null;
  return { pick, harness };
}

const modelLists = new Map<string, Promise<AgentModel[]>>();
function useModels(api: Api, harness: string | undefined) {
  const [models, setModels] = useState<AgentModel[] | null>(null);
  useEffect(() => {
    if (!harness) return;
    let live = true;
    setModels(null);
    let list = modelLists.get(harness);
    if (!list) {
      list = api.agentModels(harness).catch(() => []);
      modelLists.set(harness, list);
      // Asked again next time if it came back empty (the agent may have been busy).
      list.then((l) => l.length || modelLists.delete(harness));
    }
    list.then((l) => live && setModels(l));
    return () => {
      live = false;
    };
  }, [harness]);
  return models;
}

const EFFORT_NAMES: Record<string, string> = { xhigh: "Extra high" };
export const effortName = (e: string) => EFFORT_NAMES[e] ?? e.charAt(0).toUpperCase() + e.slice(1);

/** The effort levels a model takes: its own list, or the agent's for its default model. */
const effortsOf = (h: Harness, models: AgentModel[] | null, model?: string) => (model ? (models?.find((m) => m.id === model)?.efforts ?? h.efforts) : h.efforts);

/** Keeps a pick valid for what the agent offers: a known effort, and a model where one is needed. */
function fit(h: Harness, models: AgentModel[] | null, p: AgentPick): AgentPick {
  let model = p.model;
  if (models && model && !models.some((m) => m.id === model)) model = undefined;
  if (!model && h.needsModel && models?.length) model = models[0]!.id;
  const effort = p.effort && effortsOf(h, models, model).includes(p.effort) ? p.effort : undefined;
  return { harness: h.id, model, effort };
}

/** Once the models are known, settles on a valid pick (e.g. the model T3 Code needs). */
function useFit(h: Harness | undefined, models: AgentModel[] | null, pick: AgentPick | null, onChange: (p: AgentPick) => void) {
  useEffect(() => {
    if (!h || !pick || !models) return;
    const f = fit(h, models, pick);
    if (f.model !== pick.model || f.effort !== pick.effort) onChange(f);
  }, [h?.id, models, pick?.model, pick?.effort]);
}

/**
 * The three choices as labelled fields. `none`: also offer nobody (the person writes it).
 */
export function AgentFields({
  api,
  harnesses,
  pick,
  onChange,
  none,
  idPrefix,
}: {
  api: Api;
  harnesses: Harness[];
  pick: AgentPick | null;
  onChange: (p: AgentPick | null) => void;
  none?: string;
  idPrefix: string;
}) {
  const h = pick ? harnesses.find((x) => x.id === pick.harness) : undefined;
  const models = useModels(api, h?.id);
  useFit(h, models, pick, onChange);
  const efforts = h ? effortsOf(h, models, pick?.model) : [];
  const id = (s: string) => `${idPrefix}-${s}`;
  return (
    <>
      {(harnesses.length > 1 || none) && (
        <div className="field">
          <label htmlFor={id("agent")}>Agent</label>
          <select
            id={id("agent")}
            value={pick?.harness ?? ""}
            onChange={(e) => {
              const next = harnesses.find((x) => x.id === e.target.value);
              onChange(next ? pickFor(next.id) : null);
            }}
          >
            {harnesses.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
            {none && <option value="">{none}</option>}
          </select>
        </div>
      )}
      {h && pick && (
        <div className="field">
          <label htmlFor={id("model")}>Model</label>
          <select id={id("model")} value={pick.model ?? ""} disabled={!models} onChange={(e) => onChange(fit(h, models, { ...pick, model: e.target.value || undefined }))}>
            {!h.needsModel && <option value="">Default</option>}
            {!models && pick.model && <option value={pick.model}>{pick.model}</option>}
            {models?.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </div>
      )}
      {h && pick && efforts.length > 0 && (
        <div className="field">
          <label htmlFor={id("effort")}>Effort</label>
          <select id={id("effort")} value={pick.effort ?? ""} onChange={(e) => onChange({ ...pick, effort: e.target.value || undefined })}>
            <option value="">Default</option>
            {efforts.map((e) => (
              <option key={e} value={e}>
                {effortName(e)}
              </option>
            ))}
          </select>
        </div>
      )}
    </>
  );
}

/**
 * A small button beside an ask box ("GPT-5.5 · High") that opens the three choices.
 * `up`: opens above it (for a box at the bottom of the screen).
 */
export function AgentPicker({ api, harnesses, up }: { api: Api; harnesses: Harness[]; up?: boolean }) {
  const { pick, harness } = usePick(harnesses);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const models = useModels(api, harness?.id);
  useFit(harness ?? undefined, models, pick, rememberPick);

  useEffect(() => {
    if (!open) return;
    const release = holdModal();
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        box.current?.querySelector<HTMLElement>(".agent-btn")?.focus();
      }
    };
    window.addEventListener("mousedown", away, true);
    window.addEventListener("keydown", key, true);
    box.current?.querySelector<HTMLElement>(".agent-pop select")?.focus();
    return () => {
      release();
      window.removeEventListener("mousedown", away, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [open]);

  if (!pick || !harness) return null;
  const modelName = pick.model ? (models?.find((m) => m.id === pick.model)?.name ?? pick.model) : null;
  // The ask box already names the agent, so the button shows the model (else the agent) and effort.
  const label = [modelName ?? harness.short, pick.effort && effortName(pick.effort)].filter(Boolean).join(" · ");
  const full = [harness.name, modelName, pick.effort && `${effortName(pick.effort)} effort`].filter(Boolean).join(", ");
  return (
    <div className="agent-picker" ref={box}>
      <button type="button" className="agent-btn" aria-haspopup="dialog" aria-expanded={open} title={`${full}. Click to change.`} onClick={() => setOpen((o) => !o)}>
        <span className="agent-label">{label}</span>
        <ChevronDown size={14} aria-hidden />
      </button>
      {open && (
        <div className={`agent-pop form${up ? " up" : ""}`} role="dialog" aria-label="Who does it">
          <AgentFields api={api} harnesses={harnesses} pick={pick} onChange={(p) => p && rememberPick(p)} idPrefix="ap" />
        </div>
      )}
    </div>
  );
}
