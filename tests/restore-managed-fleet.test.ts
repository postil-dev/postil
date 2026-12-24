import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { validateReadback, authenticate, captureManifest, restore, workerReady, validateCallerEvent, validateManifest, recoveryFailureDiagnostic, recoveryCommandFailure, type Adapter, type Manifest } from "../scripts/restore-managed-fleet";

const sourceSha = "a".repeat(40), targetSha = "b".repeat(40), head = "c".repeat(40);
process.env.METRICS_API_KEY = "fixture-only";
const sourceImage = `registry.fly.io/postil-web@sha256:${"d".repeat(64)}`;
const targetImage = `registry.fly.io/postil-web@sha256:${"e".repeat(64)}`;
const secrets = [{ name: "DATABASE_URL", digest: "one-way-digest", status: "Deployed" },
  { name: "POSTIL_REVIEW_FEEDBACK_ENABLED", digest: "feedback-digest", status: "Deployed" }];
function source() {
  return ["web", "web", "worker", "worker", "monitor"].map((group, index) => ({
    id: `a${index}`, region: "lhr", state: "started", host_status: "ok", checks: [{ status: "passing" }],
    image_ref: { registry: "registry.fly.io", repository: "postil-web", digest: `sha256:${"d".repeat(64)}` },
    release: sourceSha,
    config: { image: sourceImage, metadata: { fly_process_group: group, fly_platform_version: "v2" },
      env: { PRIVATE_FIXTURE: "raw-environment-value" }, mounts: group === "monitor" ? [{ path: "/var/lib/postil-monitor", volume: "vol_test" }] : [] },
  }));
}
function fixture() {
  const machines = source();
  const manifest = captureManifest({ machines, secrets: structuredClone(secrets), activeIds: machines.map(item => item.id),
    retainedIds: [], runId: 100, attempt: 1, workflowHead: head, runtimeTarget: targetSha, sourceSha, sourceImage, targetImage });
  return { machines, manifest };
}
type State = { machines: ReturnType<typeof source>; secrets: typeof secrets; manifest: Manifest;
  newer?: Manifest; newerAttempt?: number; mutateThenFail?: boolean; conflict?: number; calls: string[];
  updateIds?: string[];
  unreadyWorkers?: string[]; unreadyAfterUpdate?: string[];
  statuses?: string[]; status?: string; interruptAfterEffect?: boolean; driftAfterEffect?: boolean;
  transitionPending?: boolean; artifactMissing?: boolean; artifactHead?: string; duplicateArtifact?: boolean;
  artifactDownloadFailures?: number;
  historicalAttempt?: number; historicalRepository?: string; expiredArtifact?: boolean; incompleteArtifacts?: boolean;
  historyMissing?: boolean };
function fake(state: State): Adapter {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "postil-recovery-test-"));
  const workflow = { id: 11, path: ".github/workflows/deploy.yml" };
  const run = (id: number, number: number) => ({ id, run_attempt: state.historicalAttempt ?? number,
    repository: { full_name: state.historicalRepository ?? "postil-dev/postil" },
    head_repository: { full_name: "postil-dev/postil" },
    event: "workflow_dispatch", workflow_id: 11, head_sha: id === 100 ? head : state.newer?.workflowHead,
    status: state.statuses?.shift() ?? state.status ?? "completed", conclusion: "failure" });
  return { temporaryDirectory, pause: async () => { if (state.transitionPending) {
    state.transitionPending = false;
    state.machines[4]!.state = "started";
  } if (state.interruptAfterEffect) {
    state.interruptAfterEffect = false; throw Error("runner disappeared");
  } }, command: async (argv, timeoutMs) => {
    state.calls.push(argv.slice(0, 3).join(" "));
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 240_000) throw Error("unbounded command");
    if (argv[0] === "gh" && argv[1] === "api") {
      const path = argv[2]!;
      if (path.endsWith("actions/workflows/deploy.yml")) return JSON.stringify(workflow);
      const attempt = path.match(/actions\/runs\/(\d+)\/attempts\/(\d+)/);
      if (attempt) return JSON.stringify(run(Number(attempt[1]), Number(attempt[2])));
      const artifacts = path.match(/actions\/runs\/(\d+)\/artifacts/);
      if (artifacts) {
        const id = Number(artifacts[1]);
        const records = (state.artifactMissing ? [] : [state.manifest, state.newer]).filter((m): m is Manifest => !!m && m.runId === id)
          .map(m => ({ name: `postil-fleet-recovery-${m.runId}-${m.attempt}`, expired: state.expiredArtifact ?? false,
            workflow_run: { id: m.runId, head_sha: state.artifactHead ?? m.workflowHead } }));
        if (state.duplicateArtifact && records[0]) records.push(structuredClone(records[0]));
        return JSON.stringify({ total_count: records.length + Number(state.incompleteArtifacts ?? false), artifacts: records });
      }
      if (/actions\/workflows\/11\/runs/.test(path)) {
        const runs = state.newer ? [{ id: state.newer.runId, run_attempt: state.newerAttempt ?? state.newer.attempt },
          { id: state.historyMissing ? 99 : 100, run_attempt: 1 }] :
          [{ id: state.historyMissing ? 99 : 100, run_attempt: state.newerAttempt ?? 1 }];
        return JSON.stringify({ total_count: runs.length, workflow_runs: runs });
      }
      throw Error(`unexpected GitHub command ${path}`);
    }
    if (argv[0] === "gh" && argv[1] === "run" && argv[2] === "download") {
      if ((state.artifactDownloadFailures ?? 0) > 0) {
        state.artifactDownloadFailures = (state.artifactDownloadFailures ?? 0) - 1;
        throw new Error("Managed fleet recovery: GitHub artifact download failed (not-found)");
      }
      const id = Number(argv[3]), name = argv[argv.indexOf("--name") + 1];
      const m = [state.manifest, state.newer].find(item => item?.runId === id &&
        name === `postil-fleet-recovery-${item.runId}-${item.attempt}`);
      if (!m) throw Error("missing artifact");
      writeFileSync(join(argv[argv.indexOf("--dir") + 1]!, "manifest.json"), JSON.stringify(m));
      return "";
    }
    if (argv[0] === "flyctl" && argv[1] === "machine" && argv[2] === "list") return JSON.stringify(state.machines);
    if (argv[0] === "flyctl" && argv[1] === "secrets") return JSON.stringify(state.secrets);
    if (argv[0] === "flyctl" && argv[1] === "volumes") return JSON.stringify([{ id: "vol_test", name: "postil_monitor_state", region: "lhr" }]);
    if (argv[0] === "flyctl" && argv[1] === "machine" && argv[2] === "exec") {
      const machine = state.machines.find(item => item.id === argv[3]);
      if (!machine || machine.state !== "started") throw Error("machine unavailable");
      if (argv[4]?.includes("service_heartbeats")) return JSON.stringify({
        ready: !state.unreadyWorkers?.includes(machine.id), release: machine.release,
      });
      return machine.release;
    }
    if (argv[0] === "flyctl" && argv[1] === "machine" && argv[2] === "update") {
      state.updateIds?.push(argv[3]!);
      if (state.conflict && state.conflict-- > 0) throw Error("conflicting lease");
      const machine = state.machines.find(item => item.id === argv[3])!;
      machine.image_ref.digest = sourceImage.split("@")[1]!;
      machine.config.image = sourceImage;
      machine.release = sourceSha;
      machine.state = "started";
      machine.host_status = "ok";
      machine.checks[0]!.status = "passing";
      if (state.unreadyAfterUpdate?.includes(machine.id))
        state.unreadyWorkers = [...(state.unreadyWorkers ?? []), machine.id];
      if (state.driftAfterEffect) {
        state.driftAfterEffect = false;
        state.machines[1]!.config.env.PRIVATE_FIXTURE = "drift";
      }
      if (state.mutateThenFail) { state.mutateThenFail = false; throw Error("acknowledgement lost"); }
      return "";
    }
    if (argv[0] === "curl") return "postil_private_monitor_heartbeat_fresh 1\npostil_private_monitor_collection_fresh 1\n";
    throw Error(`unexpected command ${argv[0]}`);
  } };
}
const same = { mode: "same-job" as const, runId: 100, attempt: 1, workflowHead: head };
const independent = { ...same, mode: "independent" as const };
function changed(state: State, ids: string[]) {
  for (const machine of state.machines.filter(item => ids.includes(item.id))) {
    machine.image_ref.digest = targetImage.split("@")[1]!;
    machine.config.image = targetImage;
    machine.release = targetSha;
  }
}
function releaseMachine(imageRef = targetImage) {
  const machine = structuredClone(source()[0]!);
  machine.id = "f0";
  machine.state = "stopped";
  machine.host_status = "";
  machine.config.metadata.fly_process_group = "fly_app_release_command";
  machine.config.mounts = [];
  machine.config.image = imageRef;
  machine.image_ref.digest = imageRef.split("@")[1]!;
  return machine;
}

describe("durable managed fleet recovery", () => {
  test.each([
    ["HTTP 403: fixture", "authentication"], ["HTTP 404: fixture", "not-found"],
    ["HTTP 429: fixture", "rate-limit"], ["HTTP 502: fixture", "service-or-network"],
    ["context deadline exceeded", "timeout"], ["unrecognized failure", "unknown"],
  ])("command failure categorizes %s without provider output", (text, category) => {
    const sensitive = randomBytes(32).toString("hex");
    expect(recoveryCommandFailure(["gh", "api", sensitive], text + sensitive))
      .toBe(`GitHub metadata read failed (${category})`);
    expect(recoveryCommandFailure(["gh", "run", "download", sensitive], text + sensitive))
      .toBe(`GitHub artifact download failed (${category})`);
  });
  test("unexpected errors and command timeouts disclose no external details", () => {
    const sensitive = randomBytes(32).toString("hex");
    expect(recoveryFailureDiagnostic(new Error(`Managed fleet recovery: ${sensitive}`)))
      .toBe("Managed fleet recovery failed closed; retain the manifest and alert.");
    expect(recoveryCommandFailure(["flyctl", sensitive], sensitive, true)).toBe("Fly command failed (timeout)");
  });
  test("the CLI reports the source-controlled reason for a failed manifest read", () => {
    const directory = mkdtempSync(join(tmpdir(), "postil-recovery-diagnostic-"));
    writeFileSync(join(directory, "manifest.json"), "null\n");
    const result = Bun.spawnSync(["bun", new URL("../scripts/restore-managed-fleet.ts", import.meta.url).pathname, "validate"], {
      env: { ...process.env, RUNNER_TEMP: directory }, stdout: "pipe", stderr: "pipe",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("Managed fleet recovery: manifest has unexpected fields");
  });

  test.each(["ready", "next-heartbeat", "wrong-process", "previous-boot", "stale", "restarted", "wrong-release"] as const)(
    "the runtime readiness program rejects %s heartbeat evidence except the current live process", async scenario => {
      let emitted: any;
      const adapter: Adapter = { temporaryDirectory: "unused", pause: async () => {}, command: async argv => {
        const program = argv[4]!.slice("bun -e '".length, -1).replaceAll("'\\''", "'");
        let statReads = 0;
        const fs = { readdirSync: () => ["10"], readFileSync: (path: string) => {
          if (path.endsWith("cmdline")) return "bun\0src/worker/index.ts\0";
          if (path === "/proc/uptime") return "20 20";
          if (path.endsWith("stat")) return "10 (bun) " + Array.from({ length: 20 }, (_, i) =>
            i === 19 ? String(scenario === "restarted" && statReads++ > 0 ? 200 : 100) : "0").join(" ");
          throw Error("unexpected read");
        } };
        let queries = 0;
        let protectedRead = false;
        class Client {
          async connect() {} async end() {}
          async query(input: string | {text: string}) {
            if (typeof input === "string" && input.startsWith("BEGIN")) {
              expect(protectedRead).toBe(false);
              expect(input).toContain("BEGIN READ ONLY");
              expect(input).toContain("SET LOCAL statement_timeout=750");
              expect(input).toContain("SET LOCAL lock_timeout=100");
              protectedRead = true;
              return { rows: [] };
            }
            if (input === "ROLLBACK") {
              protectedRead = false;
              return { rows: [] };
            }
            expect(protectedRead).toBe(true);
            return { rows: [{ instance_id: scenario === "wrong-process" ||
              (scenario === "next-heartbeat" && queries++ < 30) ? "fixture-other-10-uuid" : "fixture-host-10-uuid",
            observed_ms: Date.now() - (scenario === "previous-boot" ? 25_000 : scenario === "stale" ? 60_000 : 0),
            age: scenario === "stale" ? 60 : 0 }] }; }
        }
        const modules: Record<string, unknown> = { "node:fs": fs, "node:os": { hostname: () => "fixture-host" },
          "node:child_process": { execFileSync: () => Buffer.from("100\n") }, pg: { Client } };
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
        await new AsyncFunction("require", "process", "console", "Bun", program)(
          (name: string) => modules[name], { env: { POSTIL_RELEASE_SHA: scenario === "wrong-release" ? targetSha : sourceSha } },
          { log: (text: string) => { emitted = JSON.parse(text); } }, { sleep: async () => {} });
        expect(protectedRead).toBe(false);
        return JSON.stringify(emitted);
      } };
      expect(await workerReady(adapter, source()[2]!, sourceSha)).toBe(scenario === "ready" || scenario === "next-heartbeat");
      expect(emitted.ready).toBe(scenario === "ready" || scenario === "next-heartbeat");
    });

  test.each([same, independent])("%s preserves the working worker when its replacement never becomes ready", async caller => {
    const { machines, manifest } = fixture();
    const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [],
      updateIds: [], unreadyAfterUpdate: ["a2"] };
    changed(state, ["a2", "a3"]);
    await expect(restore(fake(state), manifest, caller)).rejects.toThrow("worker");
    expect(state.updateIds).toEqual(["a2"]);
    expect(state.machines[3]!.release).toBe(targetSha);
  });

  test("does not report recovery success while a source worker has no ready heartbeat", async () => {
    const { machines, manifest } = fixture();
    const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [],
      updateIds: [], unreadyWorkers: ["a2"] };
    await expect(restore(fake(state), manifest, independent)).rejects.toThrow("worker");
    expect(state.updateIds).toEqual([]);
  });

  test("source capture excludes an admitted release command from the immutable manifest", () => {
    for (const admittedImage of [sourceImage, targetImage]) {
      const machines = [...source(), releaseMachine(admittedImage)];
      const manifest = captureManifest({ machines, secrets: structuredClone(secrets),
        activeIds: machines.slice(0, 5).map(machine => machine.id), retainedIds: [], runId: 100,
        attempt: 1, workflowHead: head, runtimeTarget: targetSha, sourceSha, sourceImage, targetImage });
      expect(manifest.active.map(machine => machine.id)).toEqual(["a0", "a1", "a2", "a3", "a4"]);
      expect(manifest.active.some(machine => machine.id === "f0")).toBe(false);
      expect(manifest.retained).toEqual([]);
    }
  });

  test("preserves an owned stopped release command during partial and source-restored recovery", async () => {
    const { machines, manifest } = fixture();
    const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [], updateIds: [] };
    state.machines.push(releaseMachine());
    changed(state, ["a0"]);
    await expect(restore(fake(state), manifest, independent)).resolves.toBe("restored");
    expect(state.updateIds).toEqual(["a0"]);
    expect(state.machines[5]).toEqual(releaseMachine());
    await expect(restore(fake(state), manifest, independent)).resolves.toBe("restored");
    expect(state.updateIds).toEqual(["a0"]);
  });

  test.each(["serving", "unknown-image", "started", "mount", "service", "duplicate", "second", "source-identity"] as const)(
    "rejects %s extra machine before recovery changes the fleet", async invalid => {
      const { machines, manifest } = fixture();
      const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [] };
      const extra = releaseMachine();
      if (invalid === "serving") extra.config.metadata.fly_process_group = "web";
      if (invalid === "unknown-image") {
        extra.image_ref.digest = `sha256:${"f".repeat(64)}`;
        extra.config.image = `registry.fly.io/postil-web@${extra.image_ref.digest}`;
      }
      if (invalid === "started") extra.state = "started";
      if (invalid === "mount") extra.config.mounts = [{ path: "/tmp", volume: "vol_extra" }];
      if (invalid === "service") Reflect.set(extra.config, "services", [{ internal_port: 8080 }]);
      if (invalid === "duplicate") extra.id = "a0";
      if (invalid === "source-identity") state.machines[1]!.region = "other";
      state.machines.push(extra);
      if (invalid === "second") state.machines.push({ ...releaseMachine(), id: "f1" });
      changed(state, ["a0"]);
      await expect(restore(fake(state), manifest, independent)).rejects.toThrow();
      expect(state.calls).not.toContain("flyctl machine update");
    });
  test("captures and verifies workers and monitor without configured health checks", async () => {
    const machines = source();
    for (const machine of machines.filter(item => item.config.metadata.fly_process_group !== "web"))
      Reflect.deleteProperty(machine, "checks");
    const manifest = captureManifest({ machines, secrets: structuredClone(secrets),
      activeIds: machines.map(machine => machine.id), retainedIds: [], runId: 100,
      attempt: 1, workflowHead: head, runtimeTarget: targetSha, sourceSha, sourceImage, targetImage });
    const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [] };
    await expect(restore(fake(state), manifest, independent)).resolves.toBe("restored");
    expect(state.calls.filter(call => call === "flyctl machine update")).toHaveLength(0);
  });

  test("capture rejects failed or malformed checks and web without checks", () => {
    for (const [index, checks] of [[0, undefined], [0, [{ status: "critical" }]],
      [2, [{ status: "critical" }]], [2, null], [4, {}]] as const) {
      const machines = source();
      if (checks === undefined) Reflect.deleteProperty(machines[index]!, "checks");
      else Reflect.set(machines[index]!, "checks", checks);
      expect(() => captureManifest({ machines, secrets: structuredClone(secrets),
        activeIds: machines.map(machine => machine.id), retainedIds: [], runId: 100,
        attempt: 1, workflowHead: head, runtimeTarget: targetSha, sourceSha, sourceImage, targetImage }))
        .toThrow("source capture is not an admitted homogeneous fleet");
    }
  });

  test("manifest contains only closed metadata and hashes raw configuration", () => {
    const { manifest } = fixture();
    const output = JSON.stringify(manifest);
    for (const forbidden of ["raw-environment-value", "PRIVATE_FIXTURE", "credential-value", "tenant-content"])
      expect(output).not.toContain(forbidden);
    expect(Object.keys(manifest)).toHaveLength(14);
    expect(() => validateManifest({ ...manifest, env: { SECRET: "credential-value" } })).toThrow();
    expect(() => validateManifest({ ...manifest, attempt: 0 })).toThrow();
    expect(() => validateManifest({ ...manifest, repository: "attacker/fork" })).toThrow();
  });

  test("generated private configuration and secret values never enter artifact bytes", () => {
    for (let sequence = 0; sequence < 12; sequence++) {
      const machines = source();
      const privateValue = `tenant-private-${randomBytes(16).toString("hex")}`;
      machines[sequence % 5]!.config.env.PRIVATE_FIXTURE = privateValue;
      const manifest = captureManifest({ machines, secrets: structuredClone(secrets),
        activeIds: machines.map(machine => machine.id), retainedIds: [], runId: 100 + sequence,
        attempt: 1, workflowHead: head, runtimeTarget: targetSha, sourceSha, sourceImage, targetImage });
      const bytes = JSON.stringify(manifest);
      expect(bytes).not.toContain(privateValue);
      expect(bytes).not.toContain("PRIVATE_FIXTURE");
      expect(bytes).not.toContain("raw-environment-value");
    }
  });

  test.each([same, independent])("%s restores partial prefixes including sole monitor", async caller => {
    for (let prefix = 0; prefix <= 5; prefix++) {
      const { machines, manifest } = fixture();
      const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [] };
      changed(state, machines.slice(0, prefix).map(item => item.id));
      await expect(restore(fake(state), manifest, caller)).resolves.toBe("restored");
      expect(state.machines.every(item => item.release === sourceSha && item.image_ref.digest === sourceImage.split("@")[1])).toBe(true);
    }
  });

  test("a lost acknowledgement and temporary lease conflict converge from fresh state", async () => {
    const { machines, manifest } = fixture();
    const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [], mutateThenFail: true, conflict: 1 };
    changed(state, ["a0", "a4"]);
    await expect(restore(fake(state), manifest, independent)).resolves.toBe("restored");
    expect(state.calls.filter(call => call === "flyctl machine update").length).toBe(3);
  });

  test("cancellation after the sole monitor stops restores it before healthy peers", async () => {
    const { machines, manifest } = fixture();
    const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [], updateIds: [] };
    changed(state, ["a0"]);
    state.machines[4]!.state = "stopped";
    const adapter = fake(state);
    await expect(restore(adapter, manifest, independent)).resolves.toBe("restored");
    const updates = state.calls.filter(call => call === "flyctl machine update");
    expect(updates).toHaveLength(2);
    expect(state.updateIds).toEqual(["a4", "a0"]);
    expect(state.machines[4]!.state).toBe("started");
  });

  test("a newer attempt without a manifest does not supersede historical recovery", async () => {
    const { machines, manifest } = fixture();
    const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [], newerAttempt: 2 };
    changed(state, ["a0"]);
    await expect(restore(fake(state), manifest, independent)).resolves.toBe("restored");
  });

  test("a newer admitted manifest supersedes even the same target", async () => {
    const { machines, manifest } = fixture();
    const newer = { ...manifest, runId: 101, attempt: 1, workflowHead: "f".repeat(40) };
    const state: State = { machines, secrets: structuredClone(secrets), manifest, newer, calls: [] };
    changed(state, ["a0"]);
    await expect(restore(fake(state), manifest, independent)).resolves.toBe("superseded");
    expect(state.calls).not.toContain("flyctl machine update");
  });

  test("a newer attempt of the same run supersedes only after manifest admission", async () => {
    const { machines, manifest } = fixture();
    const newer = { ...manifest, attempt: 2 };
    const state: State = { machines, secrets: structuredClone(secrets), manifest, newer, newerAttempt: 2, calls: [] };
    changed(state, ["a0"]);
    await expect(restore(fake(state), manifest, independent)).resolves.toBe("superseded");
    expect(state.calls).not.toContain("flyctl machine update");
  });

  test("only fresh upload validation waits for the artifact count and list to converge", async () => {
    for (const lag of [0, 1, 2, 3, 4]) {
      const { machines, manifest } = fixture();
      const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [] };
      const adapter = fake(state);
      const command = adapter.command;
      let reads = 0;
      const delays: number[] = [];
      adapter.pause = async ms => { delays.push(ms); };
      adapter.command = async (...args) => {
        const raw = await command(...args);
        if (!args[0][2]?.includes("/artifacts?") || ++reads > lag) return raw;
        return JSON.stringify({ total_count: 0, artifacts: JSON.parse(raw).artifacts });
      };
      if (lag <= 3) await validateReadback(adapter, manifest);
      else await expect(validateReadback(adapter, manifest)).rejects.toThrow("artifact enumeration changed");
      expect(delays).toEqual([1000, 2000, 4000].slice(0, lag));
      expect(reads).toBe(Math.min(4, lag + 1));
      expect(state.calls.filter(c => c.startsWith("gh run download"))).toHaveLength(lag <= 3 ? 1 : 0);
      expect(state.calls.some(c => c.startsWith("flyctl"))).toBe(false);
    }
  });

  test("fresh readback retries an absent row but never retries untrusted metadata or recovery", async () => {
    for (const scenario of ["empty", "count-first", "expired", "duplicate", "wrong-head", "recovery"] as const) {
      const { machines, manifest } = fixture();
      const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [],
        expiredArtifact: scenario === "expired", duplicateArtifact: scenario === "duplicate" };
      if (scenario === "wrong-head") state.artifactHead = "0".repeat(40);
      const adapter = fake(state);
      const command = adapter.command;
      let reads = 0;
      adapter.command = async (...args) => {
        const raw = await command(...args);
        if (!args[0][2]?.includes("/artifacts?") || ++reads > 1) return raw;
        if (scenario === "empty" || scenario === "count-first")
          return JSON.stringify({ total_count: Number(scenario === "count-first"), artifacts: [] });
        return JSON.stringify({ total_count: 0, artifacts: JSON.parse(raw).artifacts });
      };
      if (scenario === "empty" || scenario === "count-first") {
        await validateReadback(adapter, manifest);
        expect(reads).toBe(2);
      } else {
        const check = scenario === "recovery" ? authenticate(adapter, manifest, same) : validateReadback(adapter, manifest);
        await expect(check).rejects.toThrow("artifact enumeration changed");
        expect(reads).toBe(1);
        expect(state.calls).not.toContain("gh run download");
      }
    }
  });

  test("transient artifact download failures are retried for the manifest read-back", async () => {
    const { machines, manifest } = fixture();
    const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [], artifactDownloadFailures: 2 };
    await expect(authenticate(fake(state), manifest, same)).resolves.toBe("owner");
    expect(state.calls.filter(call => call.startsWith("gh run download"))).toHaveLength(3);
  });

  test("same-job caller owns an in-progress attempt; independent caller requires completion", async () => {
    const { machines, manifest } = fixture();
    const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [], status: "in_progress" };
    changed(state, ["a0"]);
    await expect(authenticate(fake(state), manifest, independent)).rejects.toThrow();
    await expect(restore(fake(state), manifest, same)).resolves.toBe("restored");
  });

  test("interruption after a provider effect resumes from the immutable manifest", async () => {
    const { machines, manifest } = fixture();
    const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [],
      mutateThenFail: true, interruptAfterEffect: true };
    changed(state, ["a0", "a4"]);
    await expect(restore(fake(state), manifest, independent)).rejects.toThrow("runner disappeared");
    expect(state.machines.filter(item => item.release === sourceSha)).toHaveLength(4);
    await expect(restore(fake(state), manifest, independent)).resolves.toBe("restored");
  });

  test("provider lease conflict exhausts the finite reconciliation budget without stealing", async () => {
    const { machines, manifest } = fixture();
    const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [], conflict: 20 };
    changed(state, ["a0"]);
    await expect(restore(fake(state), manifest, independent)).rejects.toThrow("bounded recovery reconciliation exhausted");
    expect(state.machines[0]!.release).toBe(targetSha);
    expect(state.calls.filter(call => call === "flyctl machine update")).toHaveLength(15);
  });

  test("configuration drift after an accepted effect halts the next update", async () => {
    const { machines, manifest } = fixture();
    const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [], driftAfterEffect: true };
    changed(state, ["a0", "a4"]);
    await expect(restore(fake(state), manifest, independent)).rejects.toThrow("runtime configuration changed");
    expect(state.calls.filter(call => call === "flyctl machine update")).toHaveLength(1);
  });

  test("generated caller, health, transition, lease and interruption sequences converge", async () => {
    for (const caller of [same, independent]) for (const unhealthy of [false, true])
      for (const transition of [false, true]) for (const lease of [false, true])
        for (const interruption of [false, true]) {
          const { machines, manifest } = fixture();
          const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [],
            conflict: Number(lease), mutateThenFail: interruption, interruptAfterEffect: interruption,
            transitionPending: transition, status: caller.mode === "same-job" ? "in_progress" : "completed" };
          changed(state, ["a0", "a4"]);
          if (unhealthy) state.machines[0]!.checks[0]!.status = "critical";
          if (transition) state.machines[4]!.state = "updating";
          const adapter = fake(state);
          if (interruption) await expect(restore(adapter, manifest, caller)).rejects.toThrow("runner disappeared");
          await expect(restore(adapter, manifest, caller)).resolves.toBe("restored");
          expect(state.machines.every(machine => machine.release === sourceSha &&
            machine.image_ref.digest === sourceImage.split("@")[1] && machine.checks[0]!.status === "passing")).toBe(true);
        }
  });

  test("recovery accepts unchanged digests when fleet deployment labels become partial", async () => {
    const { machines, manifest } = fixture();
    const state: State = { machines, secrets: secrets.map(item => ({ ...item, status: "Partial" })), manifest, calls: [] };
    changed(state, ["a0", "a1", "a2", "a3", "a4"]);
    await expect(restore(fake(state), manifest, independent)).resolves.toBe("restored");
    expect(state.machines.every(machine => machine.release === sourceSha)).toBe(true);
  });

  test("invalid provenance and drift cause no updates", async () => {
    for (const change of ["secret", "volume", "config", "run", "head"] as const) {
      const { machines, manifest } = fixture();
      const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [] };
      changed(state, ["a0"]);
      if (change === "secret") state.secrets[0]!.digest = "changed";
      if (change === "volume") state.machines[4]!.config.mounts[0]!.volume = "vol_other";
      if (change === "config") state.machines[1]!.config.env.PRIVATE_FIXTURE = "drift";
      const caller = change === "run" ? { ...independent, runId: 9 } :
        change === "head" ? { ...independent, workflowHead: "0".repeat(40) } : independent;
      await expect(restore(fake(state), manifest, caller)).rejects.toThrow();
      expect(state.calls).not.toContain("flyctl machine update");
    }
  });

  test("missing, duplicate and wrongly bound artifacts or historical attempts make zero Fly calls", async () => {
    for (const invalid of ["missing", "duplicate", "head", "attempt", "repository", "expired", "incomplete", "history"] as const) {
      const { machines, manifest } = fixture();
      const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [] };
      changed(state, ["a0"]);
      if (invalid === "missing") state.artifactMissing = true;
      if (invalid === "duplicate") state.duplicateArtifact = true;
      if (invalid === "head") state.artifactHead = "0".repeat(40);
      if (invalid === "attempt") state.historicalAttempt = 2;
      if (invalid === "repository") state.historicalRepository = "attacker/fork";
      if (invalid === "expired") state.expiredArtifact = true;
      if (invalid === "incomplete") state.incompleteArtifacts = true;
      if (invalid === "history") state.historyMissing = true;
      await expect(restore(fake(state), manifest, independent)).rejects.toThrow();
      expect(state.calls.every(call => !call.startsWith("flyctl"))).toBe(true);
    }
  });

  test("an image outside the two admitted immutable references stops before mutation", async () => {
    const { machines, manifest } = fixture();
    const state: State = { machines, secrets: structuredClone(secrets), manifest, calls: [] };
    state.machines[0]!.image_ref.digest = `sha256:${randomBytes(32).toString("hex")}`;
    await expect(restore(fake(state), manifest, independent)).rejects.toThrow("outside admitted source and target");
    expect(state.calls).not.toContain("flyctl machine update");
  });

  test("completed workflow event and manual fallback bind exact historical attempt", () => {
    const repository = { full_name: "postil-dev/postil", default_branch: "main" };
    const event = { action: "completed", repository, workflow_run: {
      id: 100, run_attempt: 1, status: "completed", head_sha: head, repository, head_repository: repository,
    } };
    expect(() => validateCallerEvent(event, independent, "workflow_run", "refs/heads/main")).not.toThrow();
    for (const invalid of [{ ...event, action: "requested" },
      { ...event, workflow_run: { ...event.workflow_run, run_attempt: 2 } },
      { ...event, workflow_run: { ...event.workflow_run, head_sha: "0".repeat(40) } },
      { ...event, workflow_run: { ...event.workflow_run, head_repository: { full_name: "attacker/fork" } } }])
      expect(() => validateCallerEvent(invalid, independent, "workflow_run", "refs/heads/main")).toThrow();
    const dispatch = { repository, inputs: { recovery_run_id: "100", recovery_attempt: "1" } };
    expect(() => validateCallerEvent(dispatch, independent, "workflow_dispatch", "refs/heads/main")).not.toThrow();
    expect(() => validateCallerEvent(dispatch, independent, "workflow_dispatch", "refs/heads/feature")).toThrow();
    expect(() => validateCallerEvent({ ...dispatch, inputs: { recovery_run_id: "101", recovery_attempt: "1" } },
      independent, "workflow_dispatch", "refs/heads/main")).toThrow();
  });

  test("workflow binds the recovery queue, attempt inputs, fleet clear and alert resolution", () => {
    const deploy = parse(readFileSync(".github/workflows/deploy.yml", "utf8"));
    const monitor = parse(readFileSync(".github/workflows/production-monitor.yml", "utf8"));
    const recovery = monitor.jobs["release-recovery"];
    expect(monitor.on.workflow_dispatch.inputs.recovery_run_id.type).toBe("string");
    expect(monitor.on.workflow_dispatch.inputs.recovery_attempt.type).toBe("string");
    expect(recovery.concurrency).toEqual({ group: "fly-deploy", queue: "max", "cancel-in-progress": false });
    expect(recovery["timeout-minutes"]).toBe(40);
    expect(recovery.permissions.actions).toBe("read");
    expect(recovery.steps[0].with.ref).toBe("${{ github.event.repository.default_branch }}");
    const fleet = recovery.steps.find((step: any) => step.id === "fleet");
    expect(fleet.run).toBe("bun scripts/restore-managed-fleet.ts independent");
    expect(fleet.if).toContain("always() && !cancelled()");
    expect(fleet.if).not.toContain("steps.preparation");
    expect(recovery.outputs["fleet-clear"]).toContain("steps.fleet.outputs.fleet-clear");
    expect(monitor.jobs["resolve-release-recovery"].if).toContain("outputs.fleet-clear == 'true'");
    expect(monitor.jobs["resolve-release-recovery"].if).toContain("needs.release-recovery.result == 'success'");
    expect(monitor.jobs["resolve-release-recovery"].if).not.toContain("outputs.clear");
    const steps = deploy.jobs.deploy.steps;
    const rollback = steps.find((step: any) => step.id === "rollback");
    expect(rollback.if).toContain("always()");
    expect(rollback.if).toContain("steps.deploy.outcome == 'cancelled'");
    expect(rollback.if).toContain("steps.activate.outcome == 'cancelled'");
    const upload = steps.find((step: any) => step.name === "Persist fleet recovery manifest before replacement");
    expect(upload.uses).toBe("actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02");
    expect(upload.with.name).toContain("github.run_attempt");
    expect(steps.findIndex((step: any) => step.name === "Read back exact persisted fleet recovery manifest"))
      .toBeLessThan(steps.findIndex((step: any) => step.id === "deploy"));
  });
});
