// Writes THIRD_PARTY_NOTICES.md from the packages and media sources that ship with the app.
// Usage: bun run notices [--check]
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { format, resolveConfig } from "prettier";

interface Manifest {
   name: string;
   version: string;
   license?: string;
   dependencies?: Record<string, string>;
   optionalDependencies?: Record<string, string>;
}
interface MediaSources {
   sources: { name: string; version: string; license: string }[];
}

const output = "THIRD_PARTY_NOTICES.md";
const read = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

/** Finds a package the way Node does, starting beside the package that needs it. */
function locate(name: string, from: string): string {
   for (let directory = from; ; directory = dirname(directory)) {
      const candidate = join(directory, "node_modules", name);
      if (existsSync(join(candidate, "package.json"))) return candidate;
      if (directory === dirname(directory)) throw new Error(`${name} is not installed. Run bun install.`);
   }
}

const shipped = new Map<string, { manifest: Manifest; text: string }>();
function add(name: string, from: string, follow = true): void {
   const directory = locate(name, from);
   const manifest = read<Manifest>(join(directory, "package.json"));
   const key = `${manifest.name} ${manifest.version}`;
   if (shipped.has(key)) return;
   const file = readdirSync(directory).find((entry) => /^licen[sc]e(\.(md|txt))?$/i.test(entry));
   const text = file ? readFileSync(join(directory, file), "utf8").replaceAll("\r\n", "\n").trim() : "";
   shipped.set(key, { manifest, text });
   if (follow) for (const dependency of Object.keys(manifest.dependencies ?? {})) add(dependency, directory);
}

const root = process.cwd();
add("electron", root, false);
for (const name of Object.keys(read<Manifest>("package.json").dependencies ?? {})) add(name, root);
const packages = [...shipped.values()].sort((a, b) => a.manifest.name.localeCompare(b.manifest.name, "en"));

const byText = new Map<string, string[]>();
for (const { manifest, text } of packages) if (text) byText.set(text, [...(byText.get(text) ?? []), manifest.name]);
const missing = packages.filter(({ text }) => !text).map(({ manifest }) => manifest.name);

const fontLicense = readFileSync("src/renderer/src/fonts/LICENSE", "utf8").replaceAll("\r\n", "\n").trim();

const media = read<MediaSources>("scripts/media-sources.json").sources;
const markdown = `# Third-party notices

AttaCut ships with the software below. Their licenses cover that software, not the videos you make.

## Media engine

\`attacut-media\` is built from \`native/\` and links these libraries. FFmpeg is built with \`--enable-gpl\`, so the engine is licensed under the GPL, version 2 or later.

| Library | Version | License |
| --- | --- | --- |
${media.map(({ name, version, license }) => `| ${name} | ${version} | ${license} |`).join("\n")}

The full license texts are in \`resources/media/LICENSE.txt\` in the installed app. Every GitHub release includes \`AttaCut-sources.zip\` with the exact sources and build scripts.

## App packages

| Package | Version | License |
| --- | --- | --- |
${packages.map(({ manifest }) => `| ${manifest.name} | ${manifest.version} | ${manifest.license ?? "See below"} |`).join("\n")}

The licenses of Chromium and the other software inside Electron are in \`LICENSES.chromium.html\` in the installed app.
${missing.length ? `\nThese packages publish no license file: ${missing.join(", ")}.\n` : ""}
## Fonts

The interface is set in Figtree, licensed under the SIL Open Font License 1.1.

## License texts

${[...byText, [fontLicense, ["Figtree"]] as const].map(([text, names]) => `### ${names.join(", ")}\n\n\`\`\`text\n${text}\n\`\`\``).join("\n\n")}
`;

const formatted = await format(markdown, { ...(await resolveConfig(output)), parser: "markdown" });
if (process.argv.includes("--check")) {
   const current = readFileSync(output, "utf8").replaceAll("\r\n", "\n");
   if (current !== formatted.replaceAll("\r\n", "\n")) throw new Error(`${output} is out of date. Run bun run notices.`);
} else {
   writeFileSync(output, formatted);
   console.log(`${output}: ${packages.length} packages, ${media.length} media libraries`);
}
