# Surface: catalog (home + script panel)

Mode: Operate. Audience: the owner and non-technical people they share it with. Ease of use first; the look must make it inviting, never busier. The owner picked this direction ("Tidy cards") from five prototypes on 2026-12-24.

## Direction

- **Cards:** calm grey cards on a plain ground (light #ffffff, dark #0f1116), each with a solid colour icon tile, the name, one line of what it does and how it is doing. The card's top right holds the one thing to do now. A script's windows sit in a tray at the bottom of its card, one click each; a hidden window says "Hidden".
- **Order:** "On now" first (waiting for an answer, always on, has a window, or running for 3 seconds), then packages of two or more scripts, then the rest.
- **Widgets panel:** opens by the clock. Tabs down the left with each script's icon tile and name, the picked widget on the right, its name and Keep on top above it, Open launcher below. A blue pin on a tab means it is kept on top. One-off scripts are not in it; they stay in the launcher.
- **Button colours mean something, everywhere:** green runs, red stops or deletes, amber needs an answer, soft blue opens or hands over to AI, solid blue is the main step (New script, Save, Send). Everything else is grey. Each has an icon and a word, never colour alone.
- **Script colours:** eight, white on each at 4.5:1 or more. No red, orange or green, since those mean something.
- **Ask AI:** one prompt, always at the bottom of the right side (the owner asked for one place and less space, 2026-12-26). With nothing open, a solid blue "Ask AI" button sits over that corner; it says when the agent is working or needs an answer, and opens the chat there. Opening a script shows the script in the same place: the prompt stays put and keeps what was typed. A switch above it ("Ask about: Disk usage / All scripts") picks what it is about and shows that conversation.
- **Type:** Figtree (bundled), one family for everything.
- **Logo:** a Y on a blue tile, its left arm green as in Run. `src-tauri/icons/icon.svg` is the source; `scripts/brand-icons.tsx` draws every other size from it.

## Guardrails

Standard controls. No decoration beyond the icon tiles. Every status is words plus colour. Nothing scrolls sideways at 1040x700 or 390x844.
