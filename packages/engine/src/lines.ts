import type { Socket } from "node:net";

/** Takes text as it arrives and calls back with each full line. */
export function eachLine(each: (line: string) => void) {
  let buf = "";
  return (chunk: string) => {
    const parts = (buf + chunk).split("\n");
    buf = parts.pop() ?? "";
    for (const line of parts) if (line) each(line);
  };
}

/** Calls back with each line a socket receives. */
export function onLines(socket: Socket, each: (line: string) => void) {
  socket.setEncoding("utf8");
  socket.on("data", eachLine(each));
}
