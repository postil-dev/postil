// The workflow contract tests run their existing fake flyctl through a named
// command adapter. This file is never imported by production recovery code.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureManifest, restore, validateSameJobDeadline, type Adapter } from "../../scripts/restore-managed-fleet";

const directory = process.env.RUNNER_TEMP!;
const read = (name: string) => JSON.parse(readFileSync(join(directory, name), "utf8"));
const changed = read("machines.json").find((machine: any) => machine.id !== "b0" &&
  `${machine.image_ref.registry}/${machine.image_ref.repository}@${machine.image_ref.digest}` !== process.env.SOURCE_IMAGE);
const targetImage = process.env.TARGET_IMAGE || (changed
  ? `${changed.image_ref.registry}/${changed.image_ref.repository}@${changed.image_ref.digest}`
  : `registry.fly.io/postil-web@sha256:${"e".repeat(64)}`);
const manifest = captureManifest({
  machines: read("postil-full-snapshot.json"), secrets: read("postil-source-secrets.json"),
  activeIds: JSON.parse(process.env.APPROVED_MACHINE_IDS!),
  retainedIds: JSON.parse(process.env.RETAINED_MACHINE_IDS ?? "[]"),
  runId: 100, attempt: 1, workflowHead: process.env.ORCHESTRATION_SHA!,
  runtimeTarget: process.env.TARGET_RELEASE_SHA!, sourceSha: process.env.SOURCE_RELEASE_SHA!,
  sourceImage: process.env.SOURCE_IMAGE!, targetImage,
});
const repo = "postil-dev/postil";
const adapter: Adapter = {
  temporaryDirectory: directory,
  pause: async ms => { appendFileSync(join(directory, "sleeps"), `${ms / 1000}\n`); },
  command: async (argv, timeoutMs) => {
    if (timeoutMs > 240_000) throw Error("unbounded command");
    if (argv[0] === "gh" && argv[1] === "api") {
      const path = argv[2]!;
      if (path.endsWith("actions/workflows/deploy.yml")) return JSON.stringify({ id: 11, path: ".github/workflows/deploy.yml" });
      if (path.includes("actions/runs/100/attempts/1")) return JSON.stringify({ id: 100, run_attempt: 1,
        repository: { full_name: repo }, head_repository: { full_name: repo }, event: "workflow_dispatch", workflow_id: 11,
        head_sha: manifest.workflowHead, status: "in_progress" });
      if (path.includes("actions/runs/100/artifacts")) return JSON.stringify({ total_count: 1,
        artifacts: [{ name: "postil-fleet-recovery-100-1", expired: false,
          workflow_run: { id: 100, head_sha: manifest.workflowHead } }] });
      if (path.includes("actions/workflows/11/runs")) return JSON.stringify({ total_count: 1,
        workflow_runs: [{ id: 100, run_attempt: 1 }] });
      throw Error("unexpected GitHub command");
    }
    if (argv[0] === "gh" && argv[1] === "run") {
      writeFileSync(join(argv[argv.indexOf("--dir") + 1]!, "manifest.json"), JSON.stringify(manifest));
      return "";
    }
    if (argv[0] === "curl") return "postil_private_monitor_heartbeat_fresh 1\npostil_private_monitor_collection_fresh 1\n";
    if (argv[0] !== "flyctl") throw Error("unexpected command");
    const command = Bun.spawnSync(["bash", "-c", 'flyctl "$@"', "--", ...argv.slice(1)],
      { stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
    if (command.exitCode !== 0) throw Error("fake flyctl command failed");
    return command.stdout.toString();
  },
};
try {
  validateSameJobDeadline(process.env.ROLLBACK_DEADLINE_EPOCH ?? "", Number(process.env.TEST_NOW_EPOCH),
    process.env.ROLLBACK_TARGET_SHA ?? "", manifest);
  const result = await restore(adapter, manifest,
    { mode: "same-job", runId: 100, attempt: 1, workflowHead: manifest.workflowHead });
  if (result !== "restored") throw Error("unexpected supersession");
} catch (error) {
  console.error(error instanceof Error ? error.message : "recovery failed");
  process.exitCode = 1;
}
