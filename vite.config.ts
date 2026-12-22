import { defineConfig, loadEnv, type Plugin } from "vite";
import preact from "@preact/preset-vite";
import { VitePWA } from "vite-plugin-pwa";

// Content Security Policy (Global Constraints). Only in the production build: the dev server
// needs inline scripts and a WebSocket for HMR.
const CSP =
  "default-src 'self'; connect-src https://api.github.com; img-src 'self' blob: data:; " +
  "style-src 'self' 'unsafe-inline'; font-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'";

function csp(): Plugin {
  return {
    name: "karteikarten-csp",
    apply: "build",
    transformIndexHtml: () => [
      { tag: "meta", attrs: { "http-equiv": "Content-Security-Policy", content: CSP }, injectTo: "head-prepend" },
    ],
  };
}

// Light background from src/ui/app.css (--hintergrund); the dark one is set in index.html.
const HELL = "#ffffff";

export default defineConfig(({ mode }) => {
  // GitHub Pages serves the app under a sub-path; VITE_BASE overrides it (env or .env file).
  const env = { ...loadEnv(mode, process.cwd(), "VITE_"), ...process.env };
  let base = env.VITE_BASE || "/karteikarten-app/";
  if (!base.startsWith("/")) base = "/" + base;
  if (!base.endsWith("/")) base += "/";

  return {
    base,
    plugins: [
      preact(),
      csp(),
      VitePWA({
        registerType: "autoUpdate",
        // registerSW.js as an external file: the CSP forbids inline scripts. With "script" the
        // plugin does not set skipWaiting/clientsClaim itself, so workbox sets them below.
        injectRegister: "script",
        // The icons are already in globPatterns below; the plugin would list them twice.
        includeManifestIcons: false,
        manifest: {
          name: "Karteikarten",
          short_name: "Karteikarten",
          lang: "de",
          display: "standalone",
          // Relative to the manifest, which lies at `base`.
          start_url: "./",
          scope: "./",
          background_color: HELL,
          theme_color: HELL,
          icons: [
            { src: "icons/icon-192.png", sizes: "192x192", type: "image/png" },
            { src: "icons/icon-512.png", sizes: "512x512", type: "image/png" },
            { src: "icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
          ],
        },
        workbox: {
          // App shell incl. the KaTeX fonts as woff2 (every browser of the app reads woff2;
          // .woff and .ttf stay in dist/ for the CSS fallbacks but are not precached).
          // The plugin adds manifest.webmanifest itself.
          globPatterns: ["**/*.{html,js,css,woff2,png,svg}"],
          // No runtimeCaching: GitHub API responses must never land in the service worker
          // cache; the app keeps its data in IndexedDB.
          sourcemap: false,
          // autoUpdate: a new deploy takes over at once instead of waiting until every app
          // window is closed. No automatic reload: the app is one chunk, and a reload would
          // interrupt a review session.
          skipWaiting: true,
          clientsClaim: true,
        },
      }),
    ],
    build: {
      sourcemap: false,
      // One chunk, no preloads: the polyfill would fetch() from 'self', which connect-src omits.
      modulePreload: { polyfill: false },
      // Fonts always as files: the CSP allows fonts only from 'self', not as data: URLs
      // (Vite would inline small KaTeX fonts otherwise).
      assetsInlineLimit: (file: string) => (/\.(woff2?|ttf|otf)$/i.test(file) ? false : undefined),
    },
  };
});
