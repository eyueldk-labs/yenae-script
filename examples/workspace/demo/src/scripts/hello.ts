import { defineScript, ask, show } from "@yenae/script";

export default defineScript({
  name: "Hello",
  description: "Shows a form, asks questions while running and shows results.",
  icon: "message",
  params: {
    name: { label: "Name", default: "world" },
    times: { type: "number", label: "Times", min: 1, max: 10, default: 3 },
    mood: { type: "select", label: "Mood", options: ["calm", "excited"], default: "calm" },
    shout: { type: "boolean", label: "Shout" },
  },
  async run({ params: { name, times, mood, shout } }) {
    for (let i = 1; i <= times; i++) {
      console.log(`Hello ${name} (${i}/${times})`);
      await Bun.sleep(300);
    }
    const color = await ask({ type: "select", label: "Favourite colour?", options: ["red", "green", "blue"] });
    if (!(await ask({ type: "boolean", label: `Show a table for ${color}?`, default: true }))) return "Skipped the table";
    show({
      table: [
        { name, mood, colour: color },
        { name: "you", mood: "curious", colour: "any" },
      ],
    });
    show({ markdown: `## Done\nYou picked **${color}**.` });
    return shout ? `HELLO ${name.toUpperCase()}!` : `Hello ${name}.`;
  },
});
