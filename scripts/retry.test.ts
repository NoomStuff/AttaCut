import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";

const script = execFileSync(
   "bun",
   ["-e", 'import { YAML } from "bun"; console.log(YAML.parse(await Bun.file(".github/workflows/retry.yml").text()).jobs.retry.steps[0].with.script)'],
   { encoding: "utf8", windowsHide: true }
);
const retry = new Function("github", "context", "core", `return (async () => {${script}})();`) as (
   github: object,
   context: object,
   core: object
) => Promise<void>;

const sha = "a".repeat(40);
const url = "https://github.com/test/app/actions/runs/7";
const passed = { id: 1, name: "win-x64 / Build", conclusion: "success", runner_id: 5, steps: [{}] };
const skipped = { id: 2, name: "mac-arm64 / Verify", conclusion: "skipped", runner_id: null, steps: [] };
const gate = { id: 3, name: "Check", conclusion: "failure", runner_id: 6, steps: [{}] };
const dropped = { id: 4, name: "mac-arm64 / Build", conclusion: "cancelled", runner_id: 0, steps: [] };
const broken = { id: 5, name: "linux-x64 / Verify", conclusion: "failure", runner_id: 8, steps: [{}] };
const noMachine = "The job was not acquired by Runner of type hosted even after multiple attempts";

async function run({
   jobs = [passed, skipped, dropped, gate] as object[],
   message = noMachine,
   attempt = 1,
   tip = sha as string | null,
   statusUrl = url,
} = {}) {
   const rerun = vi.fn();
   const status = vi.fn();
   const github = {
      paginate: (endpoint: () => unknown) => endpoint(),
      rest: {
         actions: { listJobsForWorkflowRunAttempt: () => jobs, reRunWorkflowFailedJobs: rerun },
         checks: { listAnnotations: () => [{ message }, { message: "Due to capacity constraints, jobs may experience longer queue times." }] },
         git: {
            getRef: async () => {
               if (!tip) throw Object.assign(new Error("Missing"), { status: 404 });
               return { data: { object: { sha: tip } } };
            },
         },
         repos: {
            listCommitStatusesForRef: () => [{ context: "Release candidate", state: "failure", target_url: statusUrl }],
            createCommitStatus: status,
         },
      },
   };
   const workflow_run = { id: 7, run_attempt: attempt, head_sha: sha, head_branch: "main", head_repository: { full_name: "test/app" }, html_url: url };
   await retry(github, { repo: { owner: "test", repo: "app" }, payload: { workflow_run } }, { info: vi.fn(), notice: vi.fn() });
   return { rerun, status };
}

it("restarts a run whose only failures never got a machine", async () => {
   const { rerun, status } = await run();
   expect(rerun).toHaveBeenCalledExactlyOnceWith({ owner: "test", repo: "app", run_id: 7 });
   expect(status).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sha, state: "pending", target_url: url }));
});

it.each([
   ["a job ran and failed", { jobs: [broken, gate] }],
   ["a job ran and failed beside one without a machine", { jobs: [dropped, broken, gate] }],
   ["a job hit its own time limit", { jobs: [{ ...broken, conclusion: "cancelled" }, gate] }],
   ["only the gate failed", { jobs: [passed, gate] }],
   ["someone cancelled the waiting job", { message: "The run was canceled by @someone." }],
   ["a newer commit is on the branch", { tip: "b".repeat(40) }],
   ["the branch is gone", { tip: null }],
])("leaves the run red when %s", async (_, scenario) => {
   const { rerun, status } = await run(scenario);
   expect(rerun).not.toHaveBeenCalled();
   expect(status).not.toHaveBeenCalled();
});

it("stops after the last attempt and says why", async () => {
   const { rerun, status } = await run({ attempt: 12 });
   expect(rerun).not.toHaveBeenCalled();
   expect(status).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ state: "failure", description: expect.stringContaining("no machine free") as string })
   );
});

it("leaves a candidate result from another run alone", async () => {
   const { rerun, status } = await run({ statusUrl: `${url}8` });
   expect(rerun).toHaveBeenCalledOnce();
   expect(status).not.toHaveBeenCalled();
});
