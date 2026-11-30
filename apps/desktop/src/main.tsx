import "@fontsource-variable/bricolage-grotesque";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { PageHost } from "./PageHost";
import "./styles.css";

// A script's page window shows only that page (see PageHost); the main window, the app.
const page = new URLSearchParams(location.search).get("page");
createRoot(document.getElementById("root")!).render(page ? <PageHost id={page} /> : <App />);
