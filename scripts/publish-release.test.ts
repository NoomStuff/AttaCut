import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { publishRelease } from "./publish-release";
import { publishedAssets } from "./release-downloads";

const publishes = ["valid", "retry draft", "newer main"];
const refuses = ["corrupt upload", "wrong commit", "rewritten main", "held version"];
it.each([...publishes, ...refuses])("publication guards: %s", async (scenario) => {
   const folder = await mkdtemp(join(tmpdir(), "attacut-publish-"));
   try {
      const sha = "a".repeat(40);
      const downloads = join(folder, "downloads");
      await mkdir(downloads);
      const names = publishedAssets("0.25.0");
      for (const name of names) await writeFile(join(downloads, name), "app");
      const release = {
         id: 1,
         tag_name: "v0.25.0",
         draft: true,
         target_commitish: sha,
         assets: names.map((name) => ({ name, size: 3, digest: "sha256:" + createHash("sha256").update("app").digest("hex") })),
      };
      let releases = scenario === "retry draft" ? [release] : [];
      const gh = vi.fn((...args: string[]): string => {
         if (args[0] === "release" && args[1] === "create") {
            expect(args).toContain("--notes");
            expect(args[args.indexOf("--notes") + 1]).toBe(
               "- Fix the export (ddddddd)\n\nSource code for the FFmpeg build bundled with AttaCut is in AttaCut-sources.zip."
            );
            expect(args).not.toContain("--notes-file");
            releases = [
               {
                  ...release,
                  id: 3,
                  draft: true,
                  target_commitish: scenario === "wrong commit" ? "b".repeat(40) : sha,
                  assets: scenario === "corrupt upload" ? release.assets.map((asset) => ({ ...asset, digest: "bad" })) : release.assets,
               },
            ];
            return "";
         }
         const path = args.find((arg) => arg.startsWith("repos/"))!;
         if (args.includes("--method")) {
            const method = args[args.indexOf("--method") + 1];
            const id = Number(path.split("/").at(-1));
            if (method === "DELETE") releases = releases.filter((item) => item.id !== id);
            else if (method === "PATCH") {
               expect(args).toContain("draft=false");
               releases = releases.map((item) => (item.id === id ? { ...item, draft: false } : item));
            } else throw new Error("Unexpected mutation");
            return "{}";
         }
         if (path.endsWith(`compare/${sha}...main`))
            return JSON.stringify({ status: scenario === "rewritten main" ? "diverged" : scenario === "newer main" ? "ahead" : "identical" });
         if (path.includes("contents/package.json"))
            return JSON.stringify({ content: Buffer.from(JSON.stringify({ version: scenario === "held version" ? "0.24.0" : "0.25.0" })).toString("base64") });
         if (path.endsWith("releases?per_page=100")) return JSON.stringify([{ tag_name: "v0.24.0", draft: false, prerelease: false }]);
         if (path.includes("/compare/v0.24.0..."))
            return JSON.stringify({ commits: [{ sha: "d".repeat(40), parents: [{}], commit: { message: "Fix the export\n\nBody." } }] });
         if (path.includes("releases?")) {
            const page = Number(new URL("https://api.github.com/" + path).searchParams.get("page"));
            return JSON.stringify(releases.slice((page - 1) * 20, page * 20));
         }
         if (path.includes("matching-refs")) return "[]";
         if (path.includes("commits/")) return JSON.stringify({ sha });
         if (path.includes("releases/")) {
            const found = releases.find((item) => item.id === Number(path.split("/").at(-1)));
            if (!found) throw new Error("Release not found by ID");
            return JSON.stringify(found);
         }
         throw new Error(`Unexpected gh call: ${args.join(" ")}`);
      });
      const successful = publishes.includes(scenario);
      const pending = publishRelease({ sha, tag: "v0.25.0", run: "123", repository: "NoomStuff/AttaCut" }, gh, downloads);
      if (successful) await pending;
      else await expect(pending).rejects.toThrow();
      const mutations = gh.mock.calls.filter((args) => args.includes("--method"));
      expect(mutations.filter((args) => args.includes("PATCH"))).toHaveLength(successful ? 1 : 0);
   } finally {
      await rm(folder, { recursive: true, force: true });
   }
});
