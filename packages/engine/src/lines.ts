import type { Socket } from "node:net";

/** Calls back with each line a socket receives. */
export function onLines(socket: Socket, each: (line: string) => void) {
  socket.setEncoding("utf8");
  let buf = "";
  socket.on("data", (chunk: string) => {
    const parts = (buf + chunk).split("\n");
    buf = parts.pop() ?? "";
    for (const line of parts) if (line) each(line);
  });
}
