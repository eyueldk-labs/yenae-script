/** The mark: a Y drawn as one stroke with a green arm joining it, green as in Run. Same drawing as src-tauri/icons/icon.svg. */
export function Logo() {
  return (
    <svg className="logo" viewBox="0 0 64 64" aria-hidden>
      <rect width="64" height="64" rx="17" fill="#2457e6" />
      <path d="M16 15.5 32 34" stroke="#7ff0b2" strokeWidth="10.5" strokeLinecap="round" />
      <path d="M48 15.5 32 34v15" fill="none" stroke="#fff" strokeWidth="10.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
