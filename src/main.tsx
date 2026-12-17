import { render } from "preact";
import { openStore } from "./sync/store";
import { App } from "./ui/App";

async function start(root: HTMLElement): Promise<void> {
  // Local preview with test data (npm run dev, then ?dev-fixtures). The whole branch, the
  // dynamic import included, is removed from the production build.
  if (import.meta.env.DEV) {
    const params = new URLSearchParams(location.search);
    if (params.has("dev-fixtures")) {
      const { devApp } = await import("./dev/fixtures");
      const dev = await devApp(params);
      render(<App store={dev.store} backend={dev.backend} />, root);
      return;
    }
  }

  let store;
  try {
    store = await openStore();
  } catch {
    render(
      <p style={{ padding: "48px 20px", fontFamily: "system-ui, sans-serif" }}>
        Der Speicher dieses Geräts ist nicht verfügbar. Im privaten Modus von Safari kann die App nichts ablegen.
      </p>,
      root,
    );
    return;
  }
  render(<App store={store} />, root);
}

const root = document.getElementById("app");
if (root) void start(root);
