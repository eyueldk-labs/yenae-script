import "@fontsource-variable/figtree";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { WindowAlone, aloneLabel } from "./ScriptWindow";
import { WidgetHolder, WidgetsPanel } from "./Widgets";
import { frameLabel } from "./widgetState";
import "./styles.css";

// The app's window, the windows panel, the frame around a script's window and, on another
// device, a script's window in a browser window of its own are one interface.
const frame = frameLabel();
const alone = aloneLabel();
createRoot(document.getElementById("root")!).render(alone ? <WindowAlone label={alone} /> : !frame ? <App /> : frame === "panel" ? <WidgetsPanel /> : <WidgetHolder label={frame.slice(2)} />);
