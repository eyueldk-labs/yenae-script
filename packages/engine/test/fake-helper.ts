/** Stands in for the remote-access helper: says what it was given, then follows what the test writes to `say`. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const arg = (name: string) => process.argv[process.argv.indexOf(`--${name}`) + 1]!;
const dir = arg("dir");
writeFileSync(join(dir, "given.json"), JSON.stringify({ to: arg("to"), key: process.env.YENAE_REMOTE_KEY }));
let said = "";
setInterval(() => {
  const say = existsSync(join(dir, "say")) ? readFileSync(join(dir, "say"), "utf8") : "";
  if (say === said) return;
  said = say;
  console.log(say);
}, 20);
for await (const line of console) if (line === "logout") break;
process.exit(0);
