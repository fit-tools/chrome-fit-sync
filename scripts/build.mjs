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
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

// The manifest's version is the one that ships, but package.json carries a copy and nothing
// keeps them together. They had already drifted six commits' worth of work behind each
// other; catching that here is cheaper than noticing after upload.
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
if (pkg.version !== manifest.version) {
  throw new Error(
    `package.json is ${pkg.version} but manifest.json is ${manifest.version} — bump both`,
  );
}

const dropped = manifest.host_permissions.filter(isDevHost);
manifest.host_permissions = manifest.host_permissions.filter((h) => !isDevHost(h));

for (const host of REQUIRED_HOSTS) {
  if (!manifest.host_permissions.includes(host)) {
    throw new Error(`Build would ship without the ${host} permission`);
  }
}

writeFileSync(join(dist, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

// Filtered rather than copied wholesale: a .DS_Store, an editor swapfile or a stray fixture
// left under src/ would otherwise ship to users and show up in store review.
cpSync(join(root, "src"), join(dist, "src"), {
  recursive: true,
  filter: (source) => !/(^|\/)(\.DS_Store|\..*\.sw[po]|.*~)$/.test(source),
});

// --- fonts ---

// The popup's CSS calls for Lexend, and an extension's content policy blocks a font CDN
// outright, so the woff2 files ship with it. Copied wholesale (it is two subsets and a
// licence), then checked below against what the stylesheet actually asks for.
cpSync(join(root, "fonts"), join(dist, "fonts"), { recursive: true });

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

// --- assert every module the build imports is actually in it ---

// The package is assembled by copying, not bundling, so a module that never made it into
// dist/ fails at load time in the user's browser rather than here. A popup whose very first
// import 404s shows an empty panel and no error the user can act on. Static scan, because
// actually importing background.js would run against a `chrome` global that does not exist
// in node.
for (const file of readdirSync(join(dist, "src"), { recursive: true })) {
  if (!String(file).endsWith(".js")) continue;
  const source = readFileSync(join(dist, "src", String(file)), "utf8");
  for (const [, specifier] of source.matchAll(/(?:^|\n)\s*import[^"']*["'](\.[^"']+)["']/g)) {
    const resolved = join(dist, "src", dirname(String(file)), specifier);
    if (!existsSync(resolved)) {
      throw new Error(`src/${file} imports ${specifier}, which is not in the build`);
    }
  }
}

// --- assert every asset the stylesheet asks for is in the build ---

// Same reasoning as the import scan above: a missing woff2 does not fail the build, it just
// silently drops the popup back to the system font, which is the sort of regression nobody
// notices until a screenshot looks wrong.
for (const css of ["src/popup.css"]) {
  const source = readFileSync(join(dist, css), "utf8");
  for (const [, url] of source.matchAll(/url\(\s*["']?(\.[^"')]+)["']?\s*\)/g)) {
    if (!existsSync(join(dist, dirname(css), url))) {
      throw new Error(`${css} references ${url}, which is not in the build`);
    }
  }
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

// Every old package goes, not just the one about to be replaced. A zip left behind from an
// earlier version sits next to the new one with nothing to tell them apart at upload time
// but the filename — and the older it is, the more likely it predates a module the current
// source imports, which makes it a package that installs and then dies on load.
for (const entry of readdirSync(root)) {
  if (/^fit-sync-.*\.zip$/.test(entry)) rmSync(join(root, entry), { force: true });
}
execFileSync("zip", ["-r", "-q", join(root, zipName), "manifest.json", "src", "icons", "fonts"], {
  cwd: dist,
});

console.log(`Built ${zipName}`);
console.log(`  version         ${manifest.version}`);
console.log(`  api             ${config.providers.freediver.apiBase}`);
console.log(`  host permissions ${manifest.host_permissions.join(", ")}`);
if (dropped.length > 0) console.log(`  dropped          ${dropped.join(", ")}`);
