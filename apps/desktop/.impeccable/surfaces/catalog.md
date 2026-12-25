# Surface: catalog (home + script panel)

Mode: Operate. Audience: the owner and non-technical people they share it with. Ease of use first; the look must make it inviting, never busier. The owner picked this direction ("Tidy cards") from five prototypes on 2026-12-24.

## Direction

- **Cards:** calm grey cards on a plain ground (light #ffffff, dark #0f1116), each with a solid colour icon tile, the name, one line of what it does and how it is doing. The card's top right holds the one thing to do now. A script's windows sit in a tray at the bottom of its card, one click each; a hidden window says "Hidden".
- **Order:** "On now" first (waiting for an answer, always on, has a window, or running for 3 seconds), then packages of two or more scripts, then the rest.
- **Widgets panel:** opens by the clock. Tabs down the left with each script's icon tile and name, the picked widget on the right, its name and Keep on top above it, Open launcher below. A blue pin on a tab means it is kept on top. One-off scripts are not in it; they stay in the launcher.
- **Button colours mean something, everywhere:** green runs, red stops or deletes, amber needs an answer, soft blue opens or hands over to the assistant, solid blue is the main step (New script, Save, Send). Everything else is grey. Each has an icon and a word, never colour alone.
- **Script colours:** eight, white on each at 4.5:1 or more. No red, orange or green, since those mean something.
- **Assistant:** a solid blue "Ask Claude" button (named after the agent) over the bottom right corner of the main area; it says when the agent is working or needs an answer. It opens the prompt at the bottom, with the conversation above it (the owner asked for a button over an always-open prompt, 2026-12-25). With a script open, that panel's own prompt takes its place, so there is one place to ask at a time.
- **Type:** Figtree (bundled), one family for everything.
- **Logo:** a Y on a blue tile, its left arm green as in Run. `src-tauri/icons/icon.svg` is the source; `scripts/brand-icons.tsx` draws every other size from it.

## Guardrails

Standard controls. No decoration beyond the icon tiles. Every status is words plus colour. Nothing scrolls sideways at 1040x700 or 390x844.
