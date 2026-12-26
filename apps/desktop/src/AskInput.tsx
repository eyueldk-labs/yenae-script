import { useEffect, useRef, type KeyboardEvent } from "react";

const MAX_HEIGHT = 120;

/** For a text box whose Enter sends its form; Shift+Enter adds a line. */
export function sendOnEnter(e: KeyboardEvent<HTMLTextAreaElement>) {
  if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
  e.preventDefault();
  e.currentTarget.form?.requestSubmit();
}

/** The text box of an ask bar: one line that grows with what you type. Enter sends, Shift+Enter adds a line. */
export function AskInput({
  value,
  onChange,
  label,
  placeholder,
  autoFocus,
}: {
  value: string;
  onChange: (text: string) => void;
  label: string;
  placeholder: string;
  autoFocus?: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);

  const fit = () => {
    const el = ref.current;
    if (!el?.offsetWidth) return;
    el.style.height = "auto";
    const full = el.scrollHeight;
    el.style.height = `${Math.min(full, MAX_HEIGHT)}px`;
    // scrollHeight is rounded, so at some display scales the text is a hair taller than the box.
    // Only a full box may scroll, or a single line gets a scrollbar.
    el.style.overflowY = full > MAX_HEIGHT ? "auto" : "hidden";
  };
  useEffect(fit, [value]);
  // A new width wraps the text differently.
  useEffect(() => {
    let width = 0;
    const watch = new ResizeObserver(([e]) => {
      if (e.contentRect.width === width) return;
      width = e.contentRect.width;
      fit();
    });
    watch.observe(ref.current!);
    return () => watch.disconnect();
  }, []);

  return (
    <textarea
      ref={ref}
      rows={1}
      value={value}
      autoFocus={autoFocus}
      aria-label={label}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={sendOnEnter}
    />
  );
}
