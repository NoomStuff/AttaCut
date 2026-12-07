import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";

const script = execFileSync(
   "bun",
   ["-e", 'import { YAML } from "bun"; console.log(YAML.parse(await Bun.file(".github/workflows/release.yml").text()).jobs.prepare.steps[0].with.script)'],
   { encoding: "utf8", windowsHide: true }
);
const select = new Function("github", "context", "core", "process", `return (async () => {${script}})();`) as (
   github: object,
   context: object,
   core: object,
   process: object
) => Promise<void>;

it.each(["new release", "public version", "superseded", "reserved tag"])("release selection: %s", async (scenario) => {
   const sha = "a".repeat(40);
   const missing = () => {
      throw Object.assign(new Error("Missing"), { status: 404 });
   };
   const tagLookup = vi.fn(scenario === "reserved tag" ? () => ({ data: { object: { sha } } }) : missing);
   const outputs: Record<string, string> = {};
   const github = {
      paginate: vi.fn(async () => []),
      rest: {
         repos: {
            getCommit: vi.fn(async () => ({
               data: {
                  sha,
                  parents: [{ sha: "c".repeat(40) }],
                  files: [{ filename: "src/main/index.ts", patch: "" }],
               },
            })),
            listCommitStatusesForRef: vi.fn(),
            createCommitStatus: vi.fn(async () => ({})),
            getContent: vi.fn(async () => ({
               data: { content: Buffer.from(JSON.stringify({ version: "1.2.3" })).toString("base64") },
            })),
            getReleaseByTag: vi.fn(async () => {
               if (scenario === "public version") return { data: { draft: false } };
               return missing();
            }),
         },
         git: {
            getRef: vi.fn(async (input: { ref: string }) =>
               input.ref === "heads/main" ? { data: { object: { sha: scenario === "superseded" ? "b".repeat(40) : sha } } } : tagLookup()
            ),
         },
      },
   };
   const core = {
      setOutput: (key: string, value: string) => {
         outputs[key] = value;
      },
      notice: vi.fn(),
      summary: { addRaw: vi.fn().mockReturnValue({ write: vi.fn() }) },
   };
   const context = {
      repo: { owner: "test", repo: "app" },
      sha,
      ref: "refs/heads/main",
      eventName: "push",
   };
   const env = { CANDIDATE_SHA: "", VERIFY_CANDIDATE: "false" };
   if (scenario === "reserved tag") {
      await expect(select(github, context, core, { env })).rejects.toThrow();
      return;
   }
   await select(github, context, core, { env });
   expect(outputs["candidate_sha"]).toBe(sha);
   // Every current main commit is a full candidate. Only superseded commits skip packaging.
   expect(outputs["build"]).toBe(scenario === "superseded" ? "false" : "true");
   expect(outputs["fast"]).toBe("false");
   expect(outputs["publish"]).toBe(scenario === "new release" ? "true" : "false");
});

it.each([
   ["version-only bump on a passing candidate", "package.json", "success", "true"],
   ["bump with other changes", "src/main/index.ts", "success", "false"],
])("release selection: %s", async (_name, filename, state, fast) => {
   const sha = "a".repeat(40);
   const missing = () => {
      throw Object.assign(new Error("Missing"), { status: 404 });
   };
   const outputs: Record<string, string> = {};
   const patch = ["@@ -4 +4 @@", '-   "version": "1.2.2",', '+   "version": "1.2.3",'].join("\n");
   const github = {
      paginate: vi.fn(async () => [{ context: "Release candidate", state }]),
      rest: {
         repos: {
            getCommit: vi.fn(async () => ({
               data: {
                  sha,
                  parents: [{ sha: "c".repeat(40) }],
                  files:
                     filename === "package.json"
                        ? [{ filename, patch }]
                        : [
                             { filename: "package.json", patch },
                             { filename, patch: "" },
                          ],
               },
            })),
            getContent: vi.fn(async () => ({ data: { content: Buffer.from(JSON.stringify({ version: "1.2.3" })).toString("base64") } })),
            getReleaseByTag: vi.fn(missing),
            listCommitStatusesForRef: vi.fn(),
            createCommitStatus: vi.fn(async () => ({})),
         },
         git: { getRef: vi.fn(async (input: { ref: string }) => (input.ref === "heads/main" ? { data: { object: { sha } } } : missing())) },
      },
   };
   const core = {
      setOutput: (key: string, value: string) => {
         outputs[key] = value;
      },
      notice: vi.fn(),
      summary: { addRaw: vi.fn().mockReturnValue({ write: vi.fn() }) },
   };
   const context = { repo: { owner: "test", repo: "app" }, sha, ref: "refs/heads/main", eventName: "push" };
   await select(github, context, core, { env: { CANDIDATE_SHA: "", VERIFY_CANDIDATE: "false" } });
   expect(outputs["publish"]).toBe("true");
   expect(outputs["fast"]).toBe(fast);
});
