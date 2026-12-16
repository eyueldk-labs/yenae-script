import { useEffect, useRef } from "react";
import { EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, MatchDecorator, ViewPlugin, keymap, lineNumbers, highlightActiveLine, drawSelection, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { HighlightStyle, bracketMatching, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { javascript } from "@codemirror/lang-javascript";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { MOD } from "./fmt";

/** Code colours from the page's light and dark tokens (see .code-editor in styles.css). */
const colours = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword], color: "var(--syn-keyword)" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "var(--syn-string)" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "var(--syn-number)" },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "var(--syn-comment)", fontStyle: "italic" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "var(--syn-function)" },
  { tag: [t.typeName, t.className, t.namespace], color: "var(--syn-type)" },
  { tag: [t.propertyName, t.definition(t.propertyName)], color: "var(--syn-property)" },
]);

function language(path: string): Extension {
  const ext = /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";
  if (/^[mc]?[jt]sx?$/.test(ext)) return javascript({ typescript: ext.includes("t"), jsx: ext.endsWith("x") || ext === "js" });
  if (ext === "json") return javascript();
  return [];
}

/** `from "./page"`, `import "./x"`, `import("./x")`: the quoted path is group 2. */
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)(["'])([^"'\n]+)\1/g;

/** Imports of the package's own files, underlined; Ctrl+click opens them. */
function importLinks(resolve: (spec: string) => string | null) {
  const deco = new MatchDecorator({
    regexp: IMPORT,
    decorate: (add, from, _to, m) => {
      const target = resolve(m[2]!);
      if (!target) return;
      const start = from + m[0].length - m[2]!.length - 1;
      add(start, start + m[2]!.length, Decoration.mark({ class: "cm-import-link", attributes: { "data-path": target, title: `${MOD}+click to open ${target}` } }));
    },
  });
  return ViewPlugin.fromClass(
    class {
      links: DecorationSet;
      constructor(view: EditorView) {
        this.links = deco.createDeco(view);
      }
      update(u: ViewUpdate) {
        this.links = deco.updateDeco(u, this.links);
      }
    },
    { decorations: (v) => v.links },
  );
}

/**
 * The code editor, for one file at a time of a script's package (loaded only when someone
 * opens it). Each file keeps its own undo history and cursor while others are open.
 */
export default function CodeEditor({
  path,
  value,
  onChange,
  onSave,
  resolve,
  onOpen,
  autoFocus = true,
}: {
  path: string;
  /** The file's text when it is first shown; later changes come from the editor. */
  value: string;
  onChange: (path: string, text: string) => void;
  onSave: () => void;
  /** The package file an import points to, if any. */
  resolve: (from: string, spec: string) => string | null;
  onOpen: (path: string) => void;
  /** Take focus when the first file shows (later files always do). */
  autoFocus?: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const states = useRef(new Map<string, EditorState>());
  const shown = useRef<string | null>(null);
  const props = useRef({ onChange, onSave, resolve, onOpen });
  props.current = { onChange, onSave, resolve, onOpen };

  const create = (file: string, doc: string) =>
    EditorState.create({
      doc,
      extensions: [
        lineNumbers(),
        EditorView.lineWrapping,
        history(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        syntaxHighlighting(colours),
        language(file),
        importLinks((spec) => props.current.resolve(file, spec)),
        keymap.of([
          { key: "Mod-s", preventDefault: true, run: () => (props.current.onSave(), true) },
          indentWithTab,
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
        ]),
        EditorView.updateListener.of((u) => u.docChanged && props.current.onChange(file, u.state.doc.toString())),
        EditorView.domEventHandlers({
          mousedown: (e) => {
            const link = (e.ctrlKey || e.metaKey) && (e.target as HTMLElement).closest?.(".cm-import-link");
            if (!link) return false;
            e.preventDefault();
            props.current.onOpen(link.getAttribute("data-path")!);
            return true;
          },
        }),
        EditorView.contentAttributes.of({ "aria-label": `Code of ${file}` }),
      ],
    });

  useEffect(() => {
    view.current = new EditorView({ parent: host.current! });
    shown.current = null;
    return () => view.current?.destroy();
  }, []);

  useEffect(() => {
    const v = view.current!;
    if (shown.current === path) return;
    const first = !shown.current;
    if (shown.current) states.current.set(shown.current, v.state);
    v.setState(states.current.get(path) ?? create(path, value));
    shown.current = path;
    if (!first || autoFocus) v.focus();
  }, [path]);

  return <div ref={host} className="code-editor" />;
}
