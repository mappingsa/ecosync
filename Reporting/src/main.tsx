import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { SharedMap } from "./share/SharedMap";
import { tokenFromPath } from "./share/shared";
import "./styles.css";

// /map/<token> is a client's shared map: no sign-in, nothing else of the app
const shared = tokenFromPath(location.pathname);

// The app's own files kept on the phone, so it opens with no signal (public/sw.js).
// Not on a client's shared map, and not while developing.
if (!shared && import.meta.env.PROD && "serviceWorker" in navigator) {
  addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
    // tell it about this page's files, which loaded before it was running
    navigator.serviceWorker.ready.then((reg) => reg.active?.postMessage({
      keep: performance.getEntriesByType("resource").map((r) => r.name).filter((n) => n.includes("/assets/")),
    }));
  });
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {shared ? <SharedMap token={shared} /> : <App />}
  </StrictMode>,
);
