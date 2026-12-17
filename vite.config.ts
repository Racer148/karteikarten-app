import { defineConfig } from "vite";
import preact from "@preact/preset-vite";

export default defineConfig({
  plugins: [preact()],
  build: {
    // Fonts always as files: the CSP allows fonts only from 'self', not as data: URLs
    // (Vite would inline small KaTeX fonts otherwise).
    assetsInlineLimit: (file) => (/\.(woff2?|ttf|otf)$/i.test(file) ? false : undefined),
  },
});
