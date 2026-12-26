/**
 * @yenae/script/view: for a script's window (a React view).
 *
 *   import { useScript, Button } from "@yenae/script/view";
 *
 *   export default function Timer() {
 *     const { state, api, window } = useScript<State>();
 *     return <Button onClick={() => api.pause()}>Pause</Button>;
 *   }
 *
 * The app ships React and these components, so a package with a view installs nothing.
 * The components follow shadcn/ui and use the app's theme (light and dark).
 */
import { Component, createElement, forwardRef, useEffect, useState, type ComponentProps, type ComponentType, type JSX, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

/** What the app puts in a script's window (see the shell's script bridge). */
interface Bridge {
  state: unknown;
  api: Record<string, (data?: unknown) => Promise<unknown>>;
  on(name: string, fn: (data: any) => void): () => void;
  emit(name: string, data?: unknown): void;
  window: { close(): void; minimize(): void; startDrag(): void };
}

function bridge(): Bridge {
  const b = (globalThis as any).yenae as Bridge | undefined;
  if (!b) throw new Error("useScript() works in a script's window in the Yenae Script app.");
  return b;
}

type Promised<A> = { [K in keyof A]: A[K] extends (data: infer D) => infer R ? (data?: D) => Promise<Awaited<R>> : A[K] extends () => infer R ? () => Promise<Awaited<R>> : never };

export interface ScriptBridge<S, A> {
  /** What the script set with `window({ state })` and `win.set({ state })`. */
  state: S;
  /** Calls the script's `api` functions; each returns a Promise of the result. */
  api: Promised<A> & Record<string, (data?: any) => Promise<any>>;
  /** Sends an event to the script (`win.on(name, fn)`). */
  emit(name: string, data?: unknown): void;
  /** Listens for the script's events (`win.emit(name, data)`). Returns a function that stops listening. */
  on(name: string, fn: (data: any) => void): () => void;
  /** This window. */
  window: { close(): void; minimize(): void; startDrag(): void };
}

/** The script's state, api and events, inside a view. Re-renders when the state changes. */
export function useScript<S = any, A = Record<string, never>>(): ScriptBridge<S, A> {
  const b = bridge();
  const [state, setState] = useState<S>(b.state as S);
  useEffect(() => b.on("state", (s) => setState(s)), []);
  return { state, api: b.api as any, emit: b.emit, on: b.on, window: b.window };
}

let root: Root | undefined;
let shows = 0;
/** The last view that drew without an error: an update that can't goes back to it. */
let good: ComponentType | undefined;

class Shown extends Component<{ view: ComponentType }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidMount() {
    if (!this.state.failed) good = this.props.view;
  }
  override componentDidCatch(e: unknown) {
    if (!good || good === this.props.view) return;
    updateFailed(e);
    mount(good);
  }
  override render() {
    return this.state.failed ? null : createElement(this.props.view);
  }
}

/** Draws a view into the page (the app does this for you), in place of the one there. */
export function mount(View: ComponentType) {
  root ??= createRoot(document.getElementById("root") ?? document.body.appendChild(document.createElement("div")));
  root.render(<Shown key={++shows} view={View} />);
}

// ---------------------------------------------------------------- live updates

/** Loads the page's stylesheets anew; the old ones stay until the new are there. */
function reloadStyles(version: number) {
  const links = [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].filter((l) => /\/_(theme|entry)\.css$/.test(new URL(l.href).pathname));
  return Promise.all(
    links.map(
      (old) =>
        new Promise<void>((resolve) => {
          const link = old.cloneNode() as HTMLLinkElement;
          link.href = `${new URL(old.href).pathname}?v=${version}`;
          link.onload = () => (old.remove(), resolve());
          link.onerror = () => (link.remove(), resolve());
          old.after(link);
        }),
    ),
  );
}

function updateFailed(e: unknown) {
  bridge().emit("yenae:update-failed", e instanceof Error ? e.message : String(e));
}

let updating = Promise.resolve();
(globalThis as any).yenae?.on("yenae:update", ({ code }: { code: boolean }) => {
  updating = updating
    .then(async () => {
      const version = Date.now();
      await reloadStyles(version);
      // It mounts itself over the view that is there.
      if (code) await import(new URL(`_entry.js?v=${version}`, document.baseURI).href);
    })
    .catch(updateFailed);
});

// ---------------------------------------------------------------- components (shadcn/ui style)

/** Joins class names, skipping empty ones. Later classes are added after earlier ones. */
export function cn(...classes: (string | false | null | undefined)[]) {
  return classes.filter(Boolean).join(" ");
}

type El<T extends keyof JSX.IntrinsicElements> = ComponentProps<T>;

const buttonVariants = {
  default: "bg-primary text-primary-foreground shadow-xs hover:bg-primary/90",
  secondary: "bg-secondary text-secondary-foreground shadow-xs hover:bg-secondary/80",
  outline: "border border-input bg-background shadow-xs hover:bg-accent hover:text-accent-foreground",
  ghost: "hover:bg-accent hover:text-accent-foreground",
  destructive: "bg-destructive text-white shadow-xs hover:bg-destructive/90",
  link: "text-primary underline-offset-4 hover:underline",
};
const buttonSizes = {
  default: "h-9 px-4 py-2",
  sm: "h-8 rounded-md gap-1.5 px-3 text-xs",
  lg: "h-10 rounded-md px-6",
  icon: "size-9",
};

export type ButtonProps = El<"button"> & { variant?: keyof typeof buttonVariants; size?: keyof typeof buttonSizes };

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ className, variant = "default", size = "default", type = "button", ...props }, ref) {
  return (
    <button
      ref={ref}
      type={type}
      className={cn(
        "inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0",
        buttonVariants[variant],
        buttonSizes[size],
        className,
      )}
      {...props}
    />
  );
});

const field =
  "w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs outline-none transition-[color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50";

export const Input = forwardRef<HTMLInputElement, El<"input">>(function Input({ className, ...props }, ref) {
  return <input ref={ref} className={cn(field, "h-9", className)} {...props} />;
});

export const Textarea = forwardRef<HTMLTextAreaElement, El<"textarea">>(function Textarea({ className, ...props }, ref) {
  return <textarea ref={ref} className={cn(field, "min-h-16 py-2", className)} {...props} />;
});

export function Label({ className, ...props }: El<"label">) {
  return <label className={cn("flex items-center gap-2 text-sm font-medium leading-none select-none", className)} {...props} />;
}

/** A dropdown: `options` as strings or { value, label }. */
export function Select({ className, options, ...props }: El<"select"> & { options: (string | { value: string; label: string })[] }) {
  return (
    <select className={cn(field, "h-9 pr-8", className)} {...props}>
      {options.map((o) => {
        const { value, label } = typeof o === "string" ? { value: o, label: o } : o;
        return (
          <option key={value} value={value}>
            {label}
          </option>
        );
      })}
    </select>
  );
}

export function Checkbox({ className, ...props }: Omit<El<"input">, "type">) {
  return <input type="checkbox" className={cn("size-4 shrink-0 rounded-sm accent-primary", className)} {...props} />;
}

/** An on/off switch. */
export function Switch({ checked, onCheckedChange, className, disabled, ...props }: Omit<El<"button">, "onChange"> & { checked: boolean; onCheckedChange?: (checked: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onCheckedChange?.(!checked)}
      className={cn(
        "inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-transparent shadow-xs transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50",
        checked ? "bg-primary" : "bg-input",
        className,
      )}
      {...props}
    >
      <span className={cn("pointer-events-none block size-4 rounded-full bg-background shadow-sm ring-0 transition-transform", checked ? "translate-x-4" : "translate-x-0.5")} />
    </button>
  );
}

export function Slider({ className, ...props }: Omit<El<"input">, "type">) {
  return <input type="range" className={cn("w-full accent-primary", className)} {...props} />;
}

export function Progress({ value = 0, className }: { value?: number; className?: string }) {
  return (
    <div className={cn("relative h-2 w-full overflow-hidden rounded-full bg-primary/20", className)} role="progressbar" aria-valuenow={value} aria-valuemin={0} aria-valuemax={100}>
      <div className="h-full bg-primary transition-all" style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
    </div>
  );
}

export function Badge({ className, variant = "default", ...props }: El<"span"> & { variant?: "default" | "secondary" | "outline" | "destructive" }) {
  const v = {
    default: "bg-primary text-primary-foreground",
    secondary: "bg-secondary text-secondary-foreground",
    outline: "border border-border text-foreground",
    destructive: "bg-destructive text-white",
  }[variant];
  return <span className={cn("inline-flex w-fit shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium whitespace-nowrap", v, className)} {...props} />;
}

export function Separator({ className, vertical }: { className?: string; vertical?: boolean }) {
  return <div role="separator" className={cn("shrink-0 bg-border", vertical ? "h-full w-px" : "h-px w-full", className)} />;
}

export function Card({ className, ...props }: El<"div">) {
  return <div className={cn("flex flex-col gap-4 rounded-xl border border-border bg-card py-4 text-card-foreground shadow-sm", className)} {...props} />;
}
export function CardHeader({ className, ...props }: El<"div">) {
  return <div className={cn("flex flex-col gap-1.5 px-4", className)} {...props} />;
}
export function CardTitle({ className, ...props }: El<"div">) {
  return <div className={cn("leading-none font-semibold", className)} {...props} />;
}
export function CardDescription({ className, ...props }: El<"div">) {
  return <div className={cn("text-sm text-muted-foreground", className)} {...props} />;
}
export function CardContent({ className, ...props }: El<"div">) {
  return <div className={cn("px-4", className)} {...props} />;
}
export function CardFooter({ className, ...props }: El<"div">) {
  return <div className={cn("flex items-center gap-2 px-4", className)} {...props} />;
}

export function Table({ className, ...props }: El<"table">) {
  return (
    <div className="relative w-full overflow-x-auto">
      <table className={cn("w-full caption-bottom text-sm", className)} {...props} />
    </div>
  );
}
export function TableHeader({ className, ...props }: El<"thead">) {
  return <thead className={cn("[&_tr]:border-b", className)} {...props} />;
}
export function TableBody({ className, ...props }: El<"tbody">) {
  return <tbody className={cn("[&_tr:last-child]:border-0", className)} {...props} />;
}
export function TableRow({ className, ...props }: El<"tr">) {
  return <tr className={cn("border-b border-border transition-colors hover:bg-muted/50", className)} {...props} />;
}
export function TableHead({ className, ...props }: El<"th">) {
  return <th className={cn("h-9 px-2 text-left align-middle font-medium whitespace-nowrap text-muted-foreground", className)} {...props} />;
}
export function TableCell({ className, ...props }: El<"td">) {
  return <td className={cn("p-2 align-middle whitespace-nowrap", className)} {...props} />;
}

/** A row of content that can be dragged to move a frameless window. */
export function DragArea({ className, children, ...props }: El<"div"> & { children?: ReactNode }) {
  return (
    <div data-drag className={cn("select-none", className)} {...props}>
      {children}
    </div>
  );
}
