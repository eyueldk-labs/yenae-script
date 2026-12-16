import { useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import type { ParamSpec } from "./api";
import { PathField, lastPart } from "./PathField";
import { store } from "./store";

export function labelOf(key: string, spec: ParamSpec) {
  if (spec.label) return spec.label;
  const s = key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_]+/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

export function defaults(params: Record<string, ParamSpec>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, p] of Object.entries(params)) {
    out[k] = p.default ?? (p.kind === "boolean" ? false : p.kind === "select" ? p.options?.[0]?.value : "");
  }
  return out;
}

/**
 * The values a script's form starts from: whichever is newer, what you last typed or the
 * values of its last run (which may have been a scheduled or agent run).
 */
export function startValues(script: { id: string; params: Record<string, ParamSpec> }, lastRun?: { params: Record<string, unknown>; startedAt: number } | null) {
  const typed = store.get<Record<string, unknown> | null>(`values:${script.id}`, null);
  const typedAt = store.get<number>(`valuesAt:${script.id}`, 0);
  const fromRun = !!lastRun && Object.keys(lastRun.params).length > 0 && lastRun.startedAt > typedAt;
  // A run's history keeps secrets as dots: those come from what was typed here instead.
  const runValues = fromRun ? Object.fromEntries(Object.entries(lastRun!.params).filter(([k]) => !script.params[k]?.secret)) : {};
  return { values: onlyFields(script.params, { ...defaults(script.params), ...(typed ?? {}), ...(fromRun ? runValues : {}) }), fromRun };
}

/** Just the values for the fields the form has now: a field the script dropped doesn't linger. */
export function onlyFields(params: Record<string, ParamSpec>, values: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(values).filter(([k]) => k in params));
}

/** Keys of required params that are empty. */
export function missing(params: Record<string, ParamSpec>, values: Record<string, unknown>) {
  return Object.entries(params)
    .filter(([k, p]) => !p.optional && p.kind !== "boolean" && (values[k] === "" || values[k] === undefined || values[k] === null))
    .map(([k]) => k);
}

/** "Older than (days)" -> { name: "Older than", unit: "days" }, so values read "30 days". */
export function splitUnit(label: string) {
  const m = /^(.*\S)\s*\(([^()]{1,16})\)$/.exec(label);
  return m ? { name: m[1]!, unit: m[2]! } : { name: label, unit: "" };
}

/** Show a param value the way the form would, e.g. for a schedule's saved values. */
export function fmtValue(spec: ParamSpec | undefined, v: unknown) {
  if (v === "" || v === undefined || v === null) return "–";
  if (spec?.secret) return "••••";
  if (spec?.kind === "boolean") return v ? "Yes" : "No";
  if (spec?.kind === "select") return spec.options?.find((o) => o.value === v)?.label ?? String(v);
  // A path reads as its folder or file name; the full path is in the editor and tooltips.
  if ((spec?.kind === "file" || spec?.kind === "folder") && typeof v === "string") return lastPart(v);
  return typeof v === "string" ? v : JSON.stringify(v);
}

export const fieldId = (key: string, prefix = "p") => `${prefix}-${key}`;

export function ParamForm({
  params,
  values,
  onChange,
  onSubmit,
  invalid = [],
  idPrefix = "p",
}: {
  params: Record<string, ParamSpec>;
  values: Record<string, unknown>;
  onChange: (v: Record<string, unknown>) => void;
  onSubmit: () => void;
  /** Required params left empty on the last Run. */
  invalid?: string[];
  /** Keeps field ids unique when two forms for one script are on screen. */
  idPrefix?: string;
}) {
  const set = (k: string, v: unknown) => onChange({ ...values, [k]: v });
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      {Object.entries(params).map(([key, p]) => (
        <Field key={key} id={key} prefix={idPrefix} spec={p} value={values[key]} invalid={invalid.includes(key)} onChange={(v) => set(key, v)} />
      ))}
      <button type="submit" hidden />
    </form>
  );
}

function Field({
  id,
  prefix,
  spec,
  value,
  invalid,
  onChange,
}: {
  id: string;
  prefix: string;
  spec: ParamSpec;
  value: unknown;
  invalid: boolean;
  onChange: (v: unknown) => void;
}) {
  const { name: label, unit } = splitUnit(labelOf(id, spec));
  const fid = fieldId(id, prefix);
  const hintId = `${fid}-hint`;
  const hint = (spec.description || invalid) && (
    <div id={hintId} className={invalid ? "hint bad" : "hint"}>
      {[invalid && "Required.", spec.description].filter(Boolean).join(" ")}
    </div>
  );
  // Shared by every text-like control: links the hint and flags an empty required value.
  const a11y = { "aria-invalid": invalid || undefined, "aria-describedby": hint ? hintId : undefined };

  if (spec.kind === "boolean") {
    return (
      <div className="field">
        <label className="check">
          <input id={fid} type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} />
          {label}
        </label>
        {hint}
      </div>
    );
  }

  let input;
  switch (spec.kind) {
    case "select":
      input = (
        <select id={fid} {...a11y} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)}>
          {spec.options?.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      );
      break;
    case "number": {
      // A number with − and + either side, and its unit after it ("30 days").
      const n = typeof value === "number" ? value : Number(value) || 0;
      const step = (d: number) => {
        let v = n + d;
        if (spec.min !== undefined) v = Math.max(spec.min, v);
        if (spec.max !== undefined) v = Math.min(spec.max, v);
        onChange(v);
      };
      input = (
        <div className="stepper">
          <button type="button" className="step" aria-label={`Less ${label}`} tabIndex={-1} onClick={() => step(-1)}>
            −
          </button>
          <input
            id={fid}
            {...a11y}
            type="number"
            inputMode="numeric"
            min={spec.min}
            max={spec.max}
            value={value === undefined || value === null ? "" : String(value)}
            onChange={(e) => onChange(e.target.value === "" ? "" : Number(e.target.value))}
          />
          <button type="button" className="step" aria-label={`More ${label}`} tabIndex={-1} onClick={() => step(1)}>
            +
          </button>
          {unit && <span className="unit">{unit}</span>}
        </div>
      );
      break;
    }
    case "file":
    case "folder":
      input = (
        <PathField
          id={fid}
          kind={spec.kind}
          title={label}
          value={String(value ?? "")}
          invalid={invalid}
          describedBy={hint ? hintId : undefined}
          onChange={onChange}
        />
      );
      break;
    default:
      input = spec.multiline ? (
        <textarea id={fid} {...a11y} rows={4} value={String(value ?? "")} placeholder={spec.placeholder} onChange={(e) => onChange(e.target.value)} />
      ) : (
        spec.secret ? (
          <SecretInput id={fid} a11y={a11y} value={String(value ?? "")} placeholder={spec.placeholder} label={label} onChange={onChange} />
        ) : (
          <input id={fid} {...a11y} type="text" value={String(value ?? "")} placeholder={spec.placeholder} onChange={(e) => onChange(e.target.value)} />
        )
      );
  }

  return (
    <div className="field">
      <label htmlFor={fid}>
        {label}
        {spec.optional && <span className="muted"> (optional)</span>}
        {/* A required value still empty: said before Run is pressed, not only after. */}
        {!spec.optional && (value === "" || value === undefined || value === null) && !invalid && <span className="need">needed</span>}
      </label>
      {input}
      {hint}
    </div>
  );
}

/** A password or key: dots until "Show" is pressed. */
function SecretInput({ id, a11y, value, placeholder, label, onChange }: { id: string; a11y: Record<string, unknown>; value: string; placeholder?: string; label: string; onChange: (v: string) => void }) {
  const [shown, setShown] = useState(false);
  return (
    <div className="secret-field">
      <input id={id} {...a11y} type={shown ? "text" : "password"} autoComplete="off" spellCheck={false} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
      <button type="button" className="ib" aria-label={`${shown ? "Hide" : "Show"} ${label}`} title={shown ? "Hide" : "Show"} aria-pressed={shown} onClick={() => setShown(!shown)}>
        {shown ? <EyeOff size={16} aria-hidden /> : <Eye size={16} aria-hidden />}
      </button>
    </div>
  );
}
