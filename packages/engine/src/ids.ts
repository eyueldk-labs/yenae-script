import { TypeID, typeid } from "typeid-js";

/** A new run's id: `run_01h455vb4pex5vsknk084sn02q` (they sort by when they were made). */
export const newRunId = () => typeid("run").toString();

/** Runs from before 0.7.12 have a plain UUID, and keep it. */
const OLD = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** A run id that came from outside (the window, an AI app). Throws when it's no run's id. */
export function runId(input: unknown): string {
  const id = String(input ?? "");
  if (OLD.test(id)) return id;
  try {
    return TypeID.fromString(id, "run").toString();
  } catch {
    throw new Error(`Not a run id: "${id}". They look like run_01h455vb4pex5vsknk084sn02q.`);
  }
}

/** A device added for remote access: `device_01h455vb4pex5vsknk084sn02q`. */
export const newDeviceId = () => typeid("device").toString();

export function deviceId(input: unknown): string {
  try {
    return TypeID.fromString(String(input ?? ""), "device").toString();
  } catch {
    throw new Error(`Not a device id: "${input}".`);
  }
}
