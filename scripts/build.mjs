/**
 * Builds the Chrome Web Store package.
 *
 * The checked-in source is dev-friendly: `manifest.json` asks for the localhost and staging
 * API hosts so a developer only has to flip `ENVIRONMENT` in `src/config.js`. A published
 * build must not carry those — they are permissions the shipped extension never exercises,
 * which is exactly what store review flags and what no honest justification can cover.
 *
 * So this strips them, asserts the result actually points at production, and zips it.
 *
 *   node scripts/build.mjs        →  dist/ + fit-sync-<version>.zip
 *
 * No dependencies. Needs the `zip` command, which ships with macOS and most Linux distros.
 */

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");

/** A host permission that only exists to make local development convenient. */
function isDevHost(host) {
  return host.startsWith("http://") || host.includes("staging.");
}

/** Hosts the shipped extension genuinely needs; the build fails if one goes missing. */
const REQUIRED_HOSTS = ["https://connect.garmin.com/*", "https://api.freediver.club/*"];

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

// --- manifest: drop the dev hosts ---

const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
const dropped = manifest.host_permissions.filter(isDevHost);
manifest.host_permissions = manifest.host_permissions.filter((h) => !isDevHost(h));

for (const host of REQUIRED_HOSTS) {
  if (!manifest.host_permissions.includes(host)) {
    throw new Error(`Build would ship without the ${host} permission`);
  }
}

writeFileSync(join(dist, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
cpSync(join(root, "src"), join(dist, "src"), { recursive: true });

// --- icons: copy exactly what the manifest asks for ---

// Derived from the manifest rather than copying icons/ wholesale, so the package never
// carries the SVG sources or the store-listing icon, and a manifest that references a
// missing file fails here instead of after upload.
const iconPaths = new Set([
  ...Object.values(manifest.icons ?? {}),
  ...Object.values(manifest.action?.default_icon ?? {}),
]);
for (const iconPath of iconPaths) {
  mkdirSync(join(dist, dirname(iconPath)), { recursive: true });
  cpSync(join(root, iconPath), join(dist, iconPath));
}

// --- assert the build talks to production ---

// Imported from dist, not src: the check has to see what actually ships.
const { config } = await import(pathToFileURL(join(dist, "src", "config.js")).href);
if (config.environment !== "production") {
  throw new Error(
    `src/config.js has ENVIRONMENT = "${config.environment}"; set it to "production" before building`,
  );
}
if (!config.providers.freediver.apiBase.startsWith("https://api.freediver.club")) {
  throw new Error(`Build resolves to ${config.providers.freediver.apiBase}, not production`);
}

// A dev host could still reach the network through a provider that never declared it, so
// check the resolved bases too rather than trusting the manifest edit alone.
for (const [id, settings] of Object.entries(config.providers)) {
  if (settings.apiBase && isDevHost(settings.apiBase)) {
    throw new Error(`Provider "${id}" resolves to the dev host ${settings.apiBase}`);
  }
}

// --- zip ---

const zipName = `fit-sync-${manifest.version}.zip`;
rmSync(join(root, zipName), { force: true });
execFileSync("zip", ["-r", "-q", join(root, zipName), "manifest.json", "src", "icons"], {
  cwd: dist,
});

console.log(`Built ${zipName}`);
console.log(`  version         ${manifest.version}`);
console.log(`  api             ${config.providers.freediver.apiBase}`);
console.log(`  host permissions ${manifest.host_permissions.join(", ")}`);
if (dropped.length > 0) console.log(`  dropped          ${dropped.join(", ")}`);
