import { fileURLToPath } from "node:url";
// Rasterises public/icons/icon.svg into the PNG icons of the app (macOS: uses `sips`).
// Run after changing the SVG: node scripts/make-icons.mjs. The PNGs are committed.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = fileURLToPath(new URL("../public/icons/", import.meta.url));
const svg = readFileSync(join(dir, "icon.svg"), "utf8");
if (!svg.includes('<g id="motiv">')) throw new Error('icon.svg needs <g id="motiv">');

// Maskable: the launcher may crop to a circle of 80 % diameter, so the motif shrinks to 80 %.
const maskable = svg.replace(
  '<g id="motiv">',
  '<g id="motiv" transform="translate(256 256) scale(0.8) translate(-256 -256)">',
);

const tmp = mkdtempSync(join(tmpdir(), "icons-"));
try {
  const maskableSvg = join(tmp, "maskable.svg");
  writeFileSync(maskableSvg, maskable);
  const jobs = [
    [join(dir, "icon.svg"), 180, "apple-touch-icon.png"],
    [join(dir, "icon.svg"), 192, "icon-192.png"],
    [join(dir, "icon.svg"), 512, "icon-512.png"],
    [maskableSvg, 512, "icon-maskable-512.png"],
  ];
  for (const [src, size, name] of jobs) {
    execFileSync("sips", ["-s", "format", "png", "-z", String(size), String(size), src, "--out", join(dir, name)], {
      stdio: "ignore",
    });
    console.log(`${name} (${size}×${size})`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
