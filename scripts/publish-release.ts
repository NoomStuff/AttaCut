import { execFileSync } from "node:child_process";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { publishedAssets } from "./release-downloads";
// @ts-expect-error The shared notes script is plain JavaScript without declarations.
import { releaseNotes } from "./release-notes.mjs";

const sourceNote = "Source code for the FFmpeg build bundled with AttaCut is in AttaCut-sources.zip.";

interface Asset {
   name: string;
   size: number;
   digest: string;
}
interface Release {
   id: number;
   tag_name: string;
   draft: boolean;
   target_commitish: string;
   assets: Asset[];
}
interface Candidate {
   sha: string;
   tag: string;
   run: string;
   repository: string;
}
type Gh = (...args: string[]) => string;

export async function publishRelease(candidate: Candidate, gh: Gh, directory = "dist/downloads"): Promise<void> {
   const { sha, tag, run, repository } = candidate;
   if (!/^[a-f0-9]{40}$/.test(sha) || !run || !repository) throw new Error("Missing verified candidate identity.");
   const api = <T>(path: string): T => JSON.parse(gh("api", `repos/${repository}/${path}`)) as T;
   // Main may move on while a release is being verified. Setting its version back holds the release.
   const assertWanted = () => {
      if (!["identical", "ahead"].includes(api<{ status: string }>(`compare/${sha}...main`).status)) throw new Error("This candidate is no longer on main.");
      const manifest = Buffer.from(api<{ content: string }>("contents/package.json?ref=main").content, "base64").toString("utf8");
      if (`v${(JSON.parse(manifest) as { version: string }).version}` !== tag) throw new Error(`Main no longer has version ${tag.slice(1)}.`);
   };
   assertWanted();
   const expected = publishedAssets(tag.slice(1));
   const names = await readdir(directory);
   if (!tag.startsWith("v") || names.length !== expected.length || names.some((name) => !expected.includes(name)))
      throw new Error("Expected exactly the published downloads and feeds.");
   const assets = names.map((name) => join(directory, name));
   const releasesByTag = (): Release[] => {
      const matches: Release[] = [];
      // GitHub's tag endpoint does not return unpublished drafts. List bounded
      // pages so retries also find drafts from earlier failed candidates.
      for (let page = 1; ; page++) {
         const releases = api<Release[]>(`releases?per_page=20&page=${page}`);
         matches.push(...releases.filter((release) => release.tag_name === tag));
         if (releases.length < 20) return matches;
      }
   };
   const existing = releasesByTag();
   async function verifyAssets(release: Release): Promise<void> {
      if (release.assets.length !== names.length) throw new Error("Release download list does not match this candidate.");
      for (const name of names) {
         const path = join(directory, name);
         const asset = release.assets.find((file) => file.name === name);
         const hash = createHash("sha256");
         for await (const chunk of createReadStream(path)) hash.update(chunk);
         if (!asset || asset.size !== (await stat(path)).size || asset.digest !== `sha256:${hash.digest("hex")}`)
            throw new Error(`Uploaded download does not match verified bytes: ${name}`);
      }
   }
   const published = existing.filter((release) => !release.draft);
   if (published.length > 1) throw new Error("Multiple public releases use this tag.");
   if (published[0]) {
      // Retrying the publication job can repair feeds without changing public files.
      if (api<{ sha: string }>(`commits/${tag}`).sha !== sha) throw new Error(`${tag} is public at another commit.`);
      await verifyAssets(published[0]);
      return;
   }
   if (api<{ ref: string }[]>(`git/matching-refs/tags/${tag}`).some((ref) => ref.ref === `refs/tags/${tag}`))
      throw new Error("An unpublished candidate must not reserve a version tag.");
   for (const release of existing) {
      if (!Number.isSafeInteger(release.id) || release.id <= 0) throw new Error("Invalid private release identity.");
      const current = api<Release>(`releases/${release.id}`);
      if (current.id !== release.id || !current.draft || current.tag_name !== tag) throw new Error("Private release changed before cleanup.");
      gh("api", "--method", "DELETE", `repos/${repository}/releases/${release.id}`);
   }
   gh(
      "release",
      "create",
      tag,
      ...assets,
      "--draft",
      "--target",
      sha,
      "--title",
      `AttaCut ${tag.slice(1)}`,
      "--notes",
      [(await releaseNotes({ tag, commit: sha, api: async (path: string) => api(path) })) as string, sourceNote].filter(Boolean).join("\n\n"),
      ...(tag.includes("-") ? ["--prerelease"] : [])
   );
   assertWanted();
   const drafts = releasesByTag();
   const draft = drafts[0];
   if (drafts.length !== 1 || !draft?.draft || !Number.isSafeInteger(draft.id) || draft.id <= 0 || draft.target_commitish !== sha)
      throw new Error("Draft candidate does not match this run.");
   await verifyAssets(draft);
   const pending = api<Release>(`releases/${draft.id}`);
   if (!pending.draft || pending.target_commitish !== sha || pending.tag_name !== tag) throw new Error("Private candidate changed before publication.");
   assertWanted();
   // Publishing creates the absent tag at the draft's verified target_commitish.
   gh("api", "--method", "PATCH", `repos/${repository}/releases/${draft.id}`, "-F", "draft=false");
   if (api<{ sha: string }>(`commits/${tag}`).sha !== sha) throw new Error("Published tag does not match the verified commit.");
}

if (import.meta.main) {
   const { GITHUB_SHA: sha, RELEASE_TAG: tag, GITHUB_RUN_ID: run, GITHUB_REPOSITORY: repository } = process.env;
   if (!sha || !tag || !run || !repository) throw new Error("Missing verified candidate identity.");
   const candidate = { sha, tag, run, repository };
   await mkdir("dist", { recursive: true });
   await writeFile("dist/release-provenance.json", JSON.stringify(candidate, null, 2) + "\n");
   await publishRelease(candidate, (...args) =>
      execFileSync("gh", args, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }).trim()
   );
}
