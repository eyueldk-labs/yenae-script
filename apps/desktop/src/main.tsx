import "@fontsource-variable/figtree";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { WidgetHolder, WidgetsPanel } from "./Widgets";
import { frameLabel } from "./widgetState";
import "./styles.css";

// The app's window, the widgets panel and the frame around a widget are one interface.
const frame = frameLabel();
createRoot(document.getElementById("root")!).render(!frame ? <App /> : frame === "panel" ? <WidgetsPanel /> : <WidgetHolder label={frame.slice(2)} />);
