import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectPhases } from "./deploy-managed-fleet";

const repository = "postil-dev/postil";
const imagePattern = /^registry\.fly\.io\/postil-web@sha256:[0-9a-f]{64}$/;
const shaPattern = /^[0-9a-f]{40}$/;
const idPattern = /^[0-9a-f]+$/;
const omittedMetadata = ["fly_release_id", "fly_release_version", "fly_flyctl_version", "fly_builder_id"];
const metadataKeys = ["schema", "repository", "runId", "attempt", "workflowHead", "runtimeTarget", "sourceSha", "sourceImage", "targetImage", "active", "retained", "retainedFingerprint", "monitorVolume", "secrets"];

type Machine = {
  id: string; region: string; state: string; host_status?: string;
  checks?: { status: string }[]; image_ref: { registry: string; repository: string; digest: string };
  config: { image?: string; metadata: { fly_process_group: string; [key: string]: string }; mounts?: { path: string; volume?: string; volume_id?: string }[]; [key: string]: unknown };
};
type Secret = { name: string; digest: string; status: string };
type Member = { id: string; group: string; region: string; configFingerprint: string };
export type Manifest = {
  schema: 1; repository: string; runId: number; attempt: number; workflowHead: string;
  runtimeTarget: string; sourceSha: string; sourceImage: string; targetImage: string;
  active: Member[]; retained: string[]; retainedFingerprint: string;
  monitorVolume: string; secrets: Secret[];
};
export type Caller = { mode: "same-job" | "independent"; runId: number; attempt: number; workflowHead: string };
export type Command = (argv: string[], timeoutMs: number, input?: string) => Promise<string>;
export type Adapter = { command: Command; pause: (ms: number) => Promise<void>; temporaryDirectory: string };

class RecoveryFailure extends Error {}
function fail(message: string): never { throw new RecoveryFailure(`Managed fleet recovery: ${message}`); }
export function recoveryFailureDiagnostic(error: unknown): string {
  return error instanceof RecoveryFailure ? error.message :
    "Managed fleet recovery failed closed; retain the manifest and alert.";
}
export function recoveryCommandFailure(argv: string[], stderr: string, timedOut = false): string {
  const operation = argv[0] === "gh" && argv[1] === "api" ? "GitHub metadata read" :
    argv[0] === "gh" && argv[1] === "run" && argv[2] === "download" ? "GitHub artifact download" :
    argv[0] === "flyctl" ? "Fly command" : "named command";
  const category = timedOut || /timed out|timeout|deadline exceeded/i.test(stderr) ? "timeout" :
    /HTTP (401|403)|unauthorized|forbidden|resource not accessible/i.test(stderr) ? "authentication" :
    /HTTP 404|not found|no artifacts/i.test(stderr) ? "not-found" :
    /HTTP 429|rate limit/i.test(stderr) ? "rate-limit" :
    /HTTP 5\d\d|connection reset|connection refused|network unreachable/i.test(stderr) ? "service-or-network" : "unknown";
  return `${operation} failed (${category})`;
}
function exactKeys(value: unknown, keys: string[]): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value);
}
function digest(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }
function normalizedConfig(machine: Machine): unknown {
  const config = structuredClone(machine.config);
  delete config.image;
  for (const key of omittedMetadata) delete config.metadata[key];
  return config;
}
function fingerprint(machine: Machine): string { return digest(normalizedConfig(machine)); }
function image(machine: Machine): string {
  return `${machine.image_ref.registry}/${machine.image_ref.repository}@${machine.image_ref.digest}`;
}
function admittedReleaseMachine(machine: Machine, sourceImage: string, targetImage: string): boolean {
  const observedImage = image(machine);
  return machine.state === "stopped" &&
    machine.config.metadata.fly_process_group === "fly_app_release_command" &&
    machine.config.metadata.fly_platform_version === "v2" &&
    (observedImage === sourceImage || observedImage === targetImage) &&
    (machine.config.image === undefined || machine.config.image === observedImage) &&
    (machine.config.mounts === undefined || (Array.isArray(machine.config.mounts) && machine.config.mounts.length === 0)) &&
    (machine.config.services === undefined || (Array.isArray(machine.config.services) && machine.config.services.length === 0));
}
function admittedMembership(machines: Machine[], activeIds: string[], retainedIds: string[], sourceImage: string, targetImage: string): boolean {
  const known = [...activeIds, ...retainedIds];
  const ids = machines.map(machine => machine.id);
  const extra = machines.filter(machine => !known.includes(machine.id));
  return new Set(known).size === known.length && new Set(ids).size === ids.length &&
    known.every(id => ids.includes(id)) && extra.length <= 1 &&
    extra.every(machine => admittedReleaseMachine(machine, sourceImage, targetImage));
}
function healthy(machine: Machine): boolean {
  const group = machine.config.metadata.fly_process_group;
  // Fly omits checks for process groups without a configured service check.
  const checks = machine.checks === undefined && (group === "worker" || group === "monitor") ? [] : machine.checks;
  return machine.state === "started" && machine.host_status === "ok" &&
    Array.isArray(checks) && checks.every(check => check.status === "passing");
}
function checkedMachines(value: unknown): Machine[] {
  if (!Array.isArray(value) || !value.every(machine => machine && typeof machine === "object" &&
    idPattern.test(machine.id) && typeof machine.region === "string" &&
    machine.config && typeof machine.config === "object" && machine.config.metadata &&
    machine.image_ref && typeof machine.image_ref === "object")) fail("invalid machine observation");
  return value as Machine[];
}
function checkedSecrets(value: unknown): Secret[] {
  if (!Array.isArray(value) || !value.every(secret => exactKeys(secret, ["name", "digest", "status"]) &&
    typeof secret.name === "string" && /^[A-Z][A-Z0-9_]*$/.test(secret.name) &&
    typeof secret.digest === "string" && secret.digest.length > 0 &&
    ["Staged", "Partial", "Deployed"].includes(secret.status)) ||
    new Set(value.map(secret => secret.name)).size !== value.length) fail("invalid secret metadata");
  return (value as Secret[]).sort((a, b) => a.name.localeCompare(b.name));
}
function monitorMount(machines: Machine[]): string {
  const monitor = machines.find(machine => machine.config.metadata.fly_process_group === "monitor");
  const mounts = monitor?.config.mounts?.filter(mount => mount.path === "/var/lib/postil-monitor") ?? [];
  const volume = mounts[0]?.volume ?? mounts[0]?.volume_id;
  if (mounts.length !== 1 || typeof volume !== "string" || !/^vol_[A-Za-z0-9]+$/.test(volume))
    fail("monitor volume identity is invalid");
  return volume;
}
function retainedProjection(machines: Machine[], retained: string[]): unknown {
  return machines.filter(machine => retained.includes(machine.id)).map(machine => ({
    id: machine.id, region: machine.region, state: machine.state, config: machine.config, image_ref: machine.image_ref,
  })).sort((a, b) => a.id.localeCompare(b.id));
}
function validateFleet(machines: Machine[], manifest: Manifest): Machine[] {
  if (!admittedMembership(machines, manifest.active.map(m => m.id), manifest.retained,
      manifest.sourceImage, manifest.targetImage))
    fail("fleet membership changed");
  const active = machines.filter(machine => manifest.active.some(member => member.id === machine.id));
  selectPhases(active);
  for (const member of manifest.active) {
    const machine = active.find(item => item.id === member.id)!;
    if (machine.region !== member.region || machine.config.metadata.fly_process_group !== member.group ||
        fingerprint(machine) !== member.configFingerprint) fail("runtime configuration changed");
    if (image(machine) !== manifest.sourceImage && image(machine) !== manifest.targetImage)
      fail("machine image is outside admitted source and target");
  }
  const held = machines.filter(machine => manifest.retained.includes(machine.id));
  if (held.some(machine => machine.state !== "stopped" || machine.config.metadata.fly_process_group !== "worker") ||
      digest(retainedProjection(machines, manifest.retained)) !== manifest.retainedFingerprint)
    fail("retained worker changed");
  if (monitorMount(active) !== manifest.monitorVolume) fail("monitor volume changed");
  return active;
}
function validateSecrets(observed: Secret[], source: Secret[]): void {
  if (observed.length !== source.length) fail("secret metadata changed");
  for (let index = 0; index < source.length; index++) {
    const old = source[index]!, current = observed[index]!;
    if (old.name !== current.name || old.digest !== current.digest ||
        !(old.status === current.status ||
          (["Partial", "Deployed"].includes(old.status) && ["Partial", "Deployed"].includes(current.status)) ||
          (old.name === "POSTIL_REVIEW_FEEDBACK_ENABLED" &&
          ((old.status === "Staged" && ["Partial", "Deployed"].includes(current.status)) ||
           (current.status === "Staged" && ["Partial", "Deployed"].includes(old.status))))))
      fail("secret metadata changed");
  }
}
export function captureManifest(input: {
  machines: unknown; secrets: unknown; activeIds: string[]; retainedIds: string[];
  runId: number; attempt: number; workflowHead: string; runtimeTarget: string; sourceSha: string; sourceImage: string; targetImage: string;
}): Manifest {
  const machines = checkedMachines(input.machines);
  const active = machines.filter(machine => input.activeIds.includes(machine.id));
  const retained = machines.filter(machine => input.retainedIds.includes(machine.id));
  selectPhases(active);
  if (!admittedMembership(machines, input.activeIds, input.retainedIds, input.sourceImage, input.targetImage) ||
      active.length !== 5 || retained.length !== input.retainedIds.length ||
      !Number.isSafeInteger(input.runId) || input.runId <= 0 || !Number.isSafeInteger(input.attempt) || input.attempt <= 0 ||
      !shaPattern.test(input.workflowHead) || !shaPattern.test(input.runtimeTarget) || !shaPattern.test(input.sourceSha) ||
      !imagePattern.test(input.sourceImage) || !imagePattern.test(input.targetImage) || input.sourceImage === input.targetImage ||
      active.some(machine => !healthy(machine) || image(machine) !== input.sourceImage) ||
      retained.some(machine => machine.state !== "stopped" || machine.config.metadata.fly_process_group !== "worker"))
    fail("source capture is not an admitted homogeneous fleet");
  return validateManifest({ schema: 1, repository, runId: input.runId, attempt: input.attempt,
    workflowHead: input.workflowHead, runtimeTarget: input.runtimeTarget, sourceSha: input.sourceSha,
    sourceImage: input.sourceImage, targetImage: input.targetImage, active: active.map(machine => ({ id: machine.id,
      group: machine.config.metadata.fly_process_group, region: machine.region, configFingerprint: fingerprint(machine),
    })).sort((a, b) => a.id.localeCompare(b.id)), retained: [...input.retainedIds].sort(),
    retainedFingerprint: digest(retainedProjection(machines, input.retainedIds)), monitorVolume: monitorMount(active),
    secrets: checkedSecrets(input.secrets),
  });
}
export function validateManifest(value: unknown): Manifest {
  if (!exactKeys(value, metadataKeys)) fail("manifest has unexpected fields");
  const m = value as Manifest;
  if (m.schema !== 1 || m.repository !== repository || !Number.isSafeInteger(m.runId) || m.runId <= 0 ||
      !Number.isSafeInteger(m.attempt) || m.attempt <= 0 || !shaPattern.test(m.workflowHead) ||
      !shaPattern.test(m.runtimeTarget) || !shaPattern.test(m.sourceSha) || !imagePattern.test(m.sourceImage) ||
      !imagePattern.test(m.targetImage) || m.targetImage === m.sourceImage ||
      !Array.isArray(m.active) || m.active.length !== 5 || !Array.isArray(m.retained) ||
      !m.retained.every(id => typeof id === "string" && idPattern.test(id)) ||
      new Set([...m.active.map(member => member.id), ...m.retained]).size !== 5 + m.retained.length ||
      !/^[0-9a-f]{64}$/.test(m.retainedFingerprint) || !/^vol_[A-Za-z0-9]+$/.test(m.monitorVolume) ||
      !m.active.every(member => exactKeys(member, ["id", "group", "region", "configFingerprint"]) &&
        idPattern.test(member.id) && ["web", "worker", "monitor"].includes(member.group) &&
        typeof member.region === "string" && /^[0-9a-f]{64}$/.test(member.configFingerprint)))
    fail("manifest binding is invalid");
  selectPhases(m.active.map(member => ({ id: member.id, config: { metadata: { fly_process_group: member.group } } })));
  checkedSecrets(m.secrets);
  return m;
}

function json(text: string): any { try { return JSON.parse(text); } catch { fail("invalid command JSON"); } }
async function github(adapter: Adapter, endpoint: string): Promise<any> {
  return json(await adapter.command(["gh", "api", `repos/${repository}/${endpoint}`], 30_000));
}
async function attempt(adapter: Adapter, runId: number, number: number): Promise<any> {
  const run = await github(adapter, `actions/runs/${runId}/attempts/${number}`);
  const workflow = await github(adapter, "actions/workflows/deploy.yml");
  if (run.id !== runId || run.run_attempt !== number || run.repository?.full_name !== repository ||
      run.head_repository?.full_name !== repository ||
      run.event !== "workflow_dispatch" || run.workflow_id !== workflow.id ||
      workflow.path !== ".github/workflows/deploy.yml" || !shaPattern.test(run.head_sha))
    fail("historical deploy attempt provenance is invalid");
  return run;
}
function artifactName(runId: number, attemptNumber: number): string {
  return `postil-fleet-recovery-${runId}-${attemptNumber}`;
}
async function artifacts(adapter: Adapter, runId: number, upload?: Manifest): Promise<any[]> {
  const entries: any[] = [];
  for (let page = 1; page <= 100; page++) {
    const endpoint = `actions/runs/${runId}/artifacts?per_page=100&page=${page}`;
    let result = await github(adapter, endpoint);
    // Right after upload the first page can expose the row before the count
    // or vice versa. Never combine snapshots or wait on recovery history.
    if (page === 1 && upload) {
      const name = artifactName(runId, upload.attempt);
      for (const delay of [1000, 2000, 4000]) {
        const rows = result.artifacts;
        if (!Array.isArray(rows)) break;
        const empty = rows.length === 0 && (result.total_count === 0 || result.total_count === 1);
        const early = result.total_count === 0 && rows.length === 1 && rows[0]?.name === name &&
          rows[0].expired === false && rows[0].workflow_run?.id === runId &&
          rows[0].workflow_run.head_sha === upload.workflowHead;
        if (!empty && !early) break;
        await adapter.pause(delay);
        result = await github(adapter, endpoint);
      }
      if (result.total_count === 1 && result.artifacts?.length === 0) fail("artifact enumeration is incomplete");
    }
    if (!Number.isSafeInteger(result.total_count) || !Array.isArray(result.artifacts)) fail("artifact enumeration is incomplete");
    entries.push(...result.artifacts);
    if (entries.length >= result.total_count) {
      if (entries.length !== result.total_count) fail("artifact enumeration changed");
      return entries;
    }
  }
  fail("artifact enumeration exceeded finite limit");
}
async function download(adapter: Adapter, runId: number, number: number, upload?: Manifest): Promise<Manifest | null> {
  const name = artifactName(runId, number);
  const found = (await artifacts(adapter, runId, upload)).filter(item => item.name === name);
  if (found.length === 0) return null;
  if (found.length !== 1 || found[0].expired || found[0].workflow_run?.id !== runId)
    fail("artifact provenance is ambiguous");
  const directory = mkdtempSync(join(adapter.temporaryDirectory, "postil-recovery-"));
  // A freshly uploaded artifact can answer 404 for a short while before GitHub
  // serves it; retry the read-back within a bounded window instead of failing
  // the deploy while the archive is still propagating.
  const argv = ["gh", "run", "download", String(runId), "--repo", repository, "--name", name, "--dir", directory];
  for (let retry = 0; ; retry++) {
    try {
      await adapter.command(argv, 60_000);
      break;
    } catch (error) {
      const diagnostic = error instanceof Error ? error.message : "";
      const transient = /GitHub artifact download failed \((not-found|unknown|service-or-network)\)$/.test(diagnostic);
      if (!transient || retry >= 7) throw error;
      await adapter.pause(Math.min(2_000 * 2 ** retry, 15_000));
    }
  }
  const manifest = validateManifest(json(readFileSync(join(directory, "manifest.json"), "utf8")));
  if (manifest.runId !== runId || manifest.attempt !== number || found[0].workflow_run.head_sha !== manifest.workflowHead)
    fail("artifact run or attempt binding is invalid");
  return manifest;
}
async function protocolEnabled(adapter: Adapter, head: string): Promise<boolean> {
  if (!shaPattern.test(head)) fail("legacy workflow head is invalid");
  const root = await github(adapter, `git/trees/${head}`);
  if (root.truncated || !Array.isArray(root.tree)) fail("workflow tree is incomplete");
  const scripts = root.tree.find((entry: any) => entry.path === "scripts" && entry.type === "tree");
  if (!scripts || !shaPattern.test(scripts.sha)) fail("workflow script tree is unavailable");
  const subtree = await github(adapter, `git/trees/${scripts.sha}`);
  if (subtree.truncated || !Array.isArray(subtree.tree)) fail("workflow script tree is incomplete");
  return subtree.tree.some((entry: any) => entry.path === "restore-managed-fleet.ts" && entry.type === "blob");
}
async function newerOwner(adapter: Adapter, manifest: Manifest): Promise<boolean> {
  const workflow = await github(adapter, "actions/workflows/deploy.yml");
  const runs: any[] = [];
  let reachedHistoricalRun = false;
  for (let page = 1; page <= 100; page++) {
    const result = await github(adapter, `actions/workflows/${workflow.id}/runs?per_page=100&page=${page}`);
    if (!Number.isSafeInteger(result.total_count) || !Array.isArray(result.workflow_runs)) fail("run enumeration is incomplete");
    runs.push(...result.workflow_runs);
    const ids = result.workflow_runs.map((run: any) => run.id);
    if (ids.some((id: unknown) => !Number.isSafeInteger(id)) || ids.some((id: number, i: number) => i > 0 && id > ids[i - 1]))
      fail("run history order is invalid");
    if (ids.some((id: number) => id <= manifest.runId)) {
      reachedHistoricalRun = ids.includes(manifest.runId);
      break;
    }
    if (runs.length >= result.total_count) {
      if (runs.length !== result.total_count) fail("run enumeration changed");
      break;
    }
    if (page === 100) fail("run enumeration exceeded finite limit");
  }
  if (!reachedHistoricalRun) fail("historical run is absent from complete ordered history");
  for (const run of runs) {
    if (!Number.isSafeInteger(run.id) || !Number.isSafeInteger(run.run_attempt) ||
        run.run_attempt < 1 || run.run_attempt > 1000)
      fail("invalid run history");
    if (run.id < manifest.runId) continue;
    for (let number = run.id === manifest.runId ? manifest.attempt + 1 : 1; number <= run.run_attempt; number++) {
      const candidate = await download(adapter, run.id, number);
      if (candidate) {
        const owner = await attempt(adapter, run.id, number);
        if (owner.head_sha !== candidate.workflowHead) fail("newer manifest provenance differs");
        return true;
      }
    }
  }
  return false;
}
export async function authenticate(adapter: Adapter, manifest: Manifest, caller: Caller): Promise<"owner" | "superseded"> {
  validateManifest(manifest);
  if (caller.runId !== manifest.runId || caller.attempt !== manifest.attempt || caller.workflowHead !== manifest.workflowHead)
    fail("caller binding differs from manifest");
  const historical = await attempt(adapter, manifest.runId, manifest.attempt);
  if (historical.head_sha !== manifest.workflowHead ||
      (caller.mode === "independent" && historical.status !== "completed") ||
      (caller.mode === "same-job" && historical.status === "completed" && historical.conclusion === "success"))
    fail("caller does not own this deploy attempt");
  const persisted = await download(adapter, manifest.runId, manifest.attempt);
  if (!persisted || canonical(persisted) !== canonical(manifest)) fail("persisted manifest differs");
  return await newerOwner(adapter, manifest) ? "superseded" : "owner";
}
export function validateCallerEvent(event: any, caller: Caller, eventName: string, ref: string): void {
  if (event?.repository?.full_name !== repository) fail("caller event repository is invalid");
  if (caller.mode === "same-job") {
    if (eventName !== "workflow_dispatch" || event.inputs === undefined) fail("same-job caller event is invalid");
    return;
  }
  if (eventName === "workflow_run") {
    if (event.action !== "completed" || event.workflow_run?.id !== caller.runId ||
        event.workflow_run?.run_attempt !== caller.attempt || event.workflow_run?.status !== "completed" ||
        event.workflow_run?.head_sha !== caller.workflowHead ||
        event.workflow_run?.repository?.full_name !== repository ||
        event.workflow_run?.head_repository?.full_name !== repository) fail("workflow_run event binding is invalid");
    return;
  }
  if (eventName !== "workflow_dispatch" || ref !== `refs/heads/${event.repository.default_branch}` ||
      String(event.inputs?.recovery_run_id) !== String(caller.runId) ||
      String(event.inputs?.recovery_attempt) !== String(caller.attempt))
    fail("manual recovery event binding is invalid");
}
async function observed(adapter: Adapter, manifest: Manifest): Promise<Machine[]> {
  const machines = checkedMachines(json(await adapter.command(["flyctl", "machine", "list", "--app", "postil-web", "--json"], 30_000)));
  validateFleet(machines, manifest);
  validateSecrets(checkedSecrets(json(await adapter.command(["flyctl", "secrets", "list", "--app", "postil-web", "--json"], 30_000))), manifest.secrets);
  const volumes = json(await adapter.command(["flyctl", "volumes", "list", "--app", "postil-web", "--json"], 30_000));
  if (!Array.isArray(volumes) || volumes.filter(item => (item.id ?? item.ID) === manifest.monitorVolume &&
      (item.name ?? item.Name) === "postil_monitor_state" && (item.region ?? item.Region) === "lhr").length !== 1)
    fail("monitor volume identity changed");
  return machines;
}
async function release(adapter: Adapter, machine: Machine): Promise<string | null> {
  for (let attemptNumber = 0; attemptNumber < 3; attemptNumber++) {
    let result: string;
    try {
      result = await adapter.command(["flyctl", "machine", "exec", machine.id,
        "bun -e 'process.stdout.write(process.env.POSTIL_RELEASE_SHA ?? \"\")'", "--app", "postil-web", "--timeout", "15"], 20_000);
    } catch {
      if (attemptNumber === 2) return null;
      await adapter.pause(2_000);
      continue;
    }
    if (!shaPattern.test(result.trim())) fail("machine runtime release is invalid");
    return result.trim();
  }
  return null;
}
export async function workerReady(adapter: Adapter, machine: Machine, expectedRelease: string): Promise<boolean> {
  // The heartbeat loop starts after startup checks and claim-loop entry. Match
  // the live PID and its start time so a previous boot cannot satisfy readiness.
  const program = `const fs=require("node:fs"),os=require("node:os");
const {execFileSync}=require("node:child_process"),{Client}=require("pg");
let c,ready=false;
const release=process.env.POSTIL_RELEASE_SHA;
try {
 if(release!==${JSON.stringify(expectedRelease)})throw Error();
 const pids=fs.readdirSync("/proc").filter(p=>/^[0-9]+$/.test(p)).filter(p=>{
  try{return fs.readFileSync("/proc/"+p+"/cmdline","utf8").split("\\0")
    .some(a=>a==="src/worker/index.ts"||a==="/app/src/worker/index.ts")}catch{return false}
 });
 if(pids.length!==1)throw Error();
 const pid=pids[0],statPath="/proc/"+pid+"/stat";
 const started=()=>{const s=fs.readFileSync(statPath,"utf8");return s.slice(s.lastIndexOf(")")+2).trim().split(/\\s+/)[19]};
 const ticks=started(),hz=Number(execFileSync("getconf",["CLK_TCK"],{timeout:1000,stdio:["ignore","pipe","ignore"]}).toString().trim());
 if(!Number.isSafeInteger(hz)||hz<=0||!Number.isSafeInteger(Number(ticks))||Number(ticks)<=0)throw Error();
 const uptime=Number(fs.readFileSync("/proc/uptime","utf8").split(" ")[0]);
 if(!Number.isFinite(uptime)||uptime<=0)throw Error();
 const startedAt=Date.now()-uptime*1000+Number(ticks)*1000/hz,prefix=os.hostname()+"-"+pid+"-";
 c=new Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:1000,query_timeout:1000,
  options:"-c default_transaction_read_only=on -c statement_timeout=750ms -c lock_timeout=100ms"});
 await c.connect();
 // Observe a full managed-worker heartbeat interval (30 seconds), since the
 // other worker can overwrite the singleton row before this probe starts.
 for(let n=0;n<40;n++){
  // End the transaction before sleeping so the next heartbeat has a fresh clock.
  await c.query("BEGIN READ ONLY; SET LOCAL statement_timeout=750; SET LOCAL lock_timeout=100");
  let r;
  try {
    r=(await c.query({text:"SELECT instance_id,extract(epoch FROM observed_at)*1000 AS observed_ms,extract(epoch FROM clock_timestamp()-observed_at) AS age FROM service_heartbeats WHERE component='worker'",query_timeout:1000})).rows[0];
  } finally {await c.query("ROLLBACK");}
  if(r&&r.instance_id.startsWith(prefix)&&Number(r.observed_ms)>=startedAt&&Number(r.age)>=0&&Number(r.age)<=45&&started()===ticks){ready=true;break}
  if(n<39)await Bun.sleep(1000);
 }
}catch{}finally{await c?.end().catch(()=>{})}
console.log(JSON.stringify({ready,release}));`;
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  try {
    const result = json(await adapter.command(["flyctl", "machine", "exec", machine.id,
      `bun -e ${quote(program)}`, "--app", "postil-web", "--timeout", "60"], 65_000));
    return result.ready === true && result.release === expectedRelease;
  } catch { return false; }
}
async function readyPeer(adapter: Adapter, active: Machine[], candidate: Machine, manifest: Manifest): Promise<boolean> {
  for (const peer of active) {
    if (peer.id === candidate.id || peer.config.metadata.fly_process_group !== candidate.config.metadata.fly_process_group || !healthy(peer)) continue;
    if (peer.config.metadata.fly_process_group !== "worker" ||
        await workerReady(adapter, peer, image(peer) === manifest.sourceImage ? manifest.sourceSha : manifest.runtimeTarget)) return true;
  }
  return false;
}
async function collection(adapter: Adapter): Promise<void> {
  const key = process.env.METRICS_API_KEY;
  if (!key || /[\r\n"\\]/.test(key)) fail("metrics credential is unavailable");
  const auth = join(adapter.temporaryDirectory, "postil-metrics-auth.conf");
  writeFileSync(auth, `header = "Authorization: Bearer ${key}"\n`, { mode: 0o600 });
  const result = await adapter.command(["curl", "--fail", "--silent", "--show-error", "--connect-timeout", "5", "--max-time", "15",
    "--config", auth, "https://postil.dev/api/metrics"], 20_000);
  if (!/^postil_private_monitor_heartbeat_fresh 1$/m.test(result) ||
      !/^postil_private_monitor_collection_fresh 1$/m.test(result)) fail("monitor collection has not resumed");
}
export async function restore(adapter: Adapter, manifest: Manifest, caller: Caller): Promise<"restored" | "superseded"> {
  if (await authenticate(adapter, manifest, caller) === "superseded") return "superseded";
  for (let pass = 0; pass < 15; pass++) {
    if (await authenticate(adapter, manifest, caller) === "superseded") return "superseded";
    const machines = await observed(adapter, manifest);
    const active = machines.filter(machine => manifest.active.some(member => member.id === machine.id));
    const needed = active.filter(machine => image(machine) !== manifest.sourceImage || !healthy(machine));
    if (!needed.length) {
      const final = await observed(adapter, manifest);
      const finalActive = final.filter(machine => manifest.active.some(member => member.id === machine.id));
      if (finalActive.some(machine => image(machine) !== manifest.sourceImage || !healthy(machine))) continue;
      for (const machine of finalActive) if (await release(adapter, machine) !== manifest.sourceSha)
        fail("source runtime SHA is not restored");
      for (const machine of finalActive.filter(item => item.config.metadata.fly_process_group === "worker"))
        if (!await workerReady(adapter, machine, manifest.sourceSha)) fail("source worker readiness is not restored");
      let collected = false;
      for (let probe = 0; probe < 10; probe++) {
        try { await collection(adapter); collected = true; break; }
        catch { if (probe < 9) await adapter.pause(30_000); }
      }
      if (!collected) fail("monitor collection did not resume within bounded wait");
      return "restored";
    }
    needed.sort((a, b) => Number(healthy(a)) - Number(healthy(b)) ||
      Number(a.config.metadata.fly_process_group !== "monitor") - Number(b.config.metadata.fly_process_group !== "monitor") ||
      a.id.localeCompare(b.id));
    const candidate = needed[0]!;
    if (candidate.state !== "started" && candidate.state !== "stopped") {
      await adapter.pause(10_000);
      continue;
    }
    if (healthy(candidate) && candidate.config.metadata.fly_process_group !== "monitor" &&
        !await readyPeer(adapter, active, candidate, manifest))
      fail("healthy machine has no ready same-group peer worker or web");
    const currentRelease = await release(adapter, candidate);
    if ((healthy(candidate) && currentRelease === null) ||
        (currentRelease !== null && currentRelease !== manifest.sourceSha && currentRelease !== manifest.runtimeTarget))
      fail("machine runtime release is outside source and target");
    if (await authenticate(adapter, manifest, caller) === "superseded") return "superseded";
    const fresh = await observed(adapter, manifest);
    const latest = fresh.find(machine => machine.id === candidate.id)!;
    if (image(latest) === manifest.sourceImage && healthy(latest)) continue;
    if (latest.state !== "started" && latest.state !== "stopped") { await adapter.pause(10_000); continue; }
    const freshActive = fresh.filter(machine => manifest.active.some(member => member.id === machine.id));
    if (healthy(latest) && latest.config.metadata.fly_process_group !== "monitor" &&
        !await readyPeer(adapter, freshActive, latest, manifest))
      fail("healthy machine lost its ready same-group peer worker or web");
    const config = structuredClone(latest.config);
    config.image = manifest.sourceImage;
    const path = join(adapter.temporaryDirectory, `postil-restore-${candidate.id}.json`);
    writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
    chmodSync(path, 0o600);
    try {
      await adapter.command(["flyctl", "machine", "update", candidate.id, "--app", "postil-web", "--machine-config", path,
        "--wait-timeout", "120", "--yes"], 240_000);
    } catch {
      // A lease conflict or an accepted update with lost acknowledgement is uncertain.
      // The command adapter has terminated and awaited the child before returning.
      await observed(adapter, manifest);
      await adapter.pause(10_000);
    }
  }
  fail("bounded recovery reconciliation exhausted");
}
export function validateSameJobDeadline(epoch: string, now: number, target: string, manifest: Manifest): void {
  if (!/^[1-9][0-9]{9}$/.test(epoch) || !Number.isSafeInteger(now) ||
      !shaPattern.test(target) || target !== manifest.runtimeTarget || Number(epoch) - now < 900)
    fail("the rollback deadline leaves insufficient time for same-job recovery");
}

async function command(argv: string[], timeoutMs: number, input?: string): Promise<string> {
  const child = Bun.spawn(argv, { stdin: input === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
  if (input !== undefined) { child.stdin!.write(input); child.stdin!.end(); }
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
  try {
    const [out, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) fail(recoveryCommandFailure(argv, stderr, timedOut));
    if (out.length > 2_000_000) fail("bounded named command output exceeded limit");
    return out;
  } finally { clearTimeout(timer); if (child.exitCode === null) { child.kill("SIGKILL"); await child.exited; } }
}

export async function validateReadback(adapter: Adapter, local: Manifest): Promise<void> {
  const admitted = await download(adapter, local.runId, local.attempt, local);
  if (!admitted || canonical(local) !== canonical(admitted)) fail("manifest readback differs");
  const historical = await attempt(adapter, local.runId, local.attempt);
  if (historical.head_sha !== local.workflowHead) fail("manifest workflow head differs");
}

async function main() {
  const mode = process.argv[2];
  const temporaryDirectory = process.env.RUNNER_TEMP;
  if (!temporaryDirectory) fail("runner temporary directory is required");
  const adapter: Adapter = { command, pause: ms => Bun.sleep(ms), temporaryDirectory };
  const runId = Number(process.env.RECOVERY_RUN_ID ?? process.env.GITHUB_RUN_ID);
  const attemptNumber = Number(process.env.RECOVERY_ATTEMPT ?? process.env.GITHUB_RUN_ATTEMPT);
  const workflowHead = process.env.RECOVERY_WORKFLOW_HEAD ?? process.env.GITHUB_SHA ?? "";
  if (mode === "capture") {
    const source = checkedMachines(json(readFileSync(join(temporaryDirectory, "postil-source-machines.json"), "utf8")));
    const current = checkedMachines(json(await command(["flyctl", "machine", "list", "--app", "postil-web", "--json"], 30_000)));
    if (source.length !== 5 || source.some(machine => {
      const now = current.find(item => item.id === machine.id);
      return !now || now.region !== machine.region || image(now) !== image(machine) || fingerprint(now) !== fingerprint(machine);
    })) fail("source fleet changed before manifest admission");
    for (const machine of current.filter(item => source.some(saved => saved.id === item.id)))
      if (await release(adapter, machine) !== process.env.ROLLBACK_SOURCE_SHA)
        fail("source release changed before manifest admission");
    const manifest = captureManifest({
      machines: current,
      secrets: json(readFileSync(join(temporaryDirectory, "postil-source-secrets.json"), "utf8")),
      activeIds: json(process.env.APPROVED_MACHINE_IDS ?? ""), retainedIds: json(process.env.RETAINED_MACHINE_IDS ?? ""),
      runId, attempt: attemptNumber, workflowHead, runtimeTarget: process.env.TARGET_RELEASE_SHA ?? "",
      sourceSha: process.env.ROLLBACK_SOURCE_SHA ?? "", sourceImage: process.env.ROLLBACK_SOURCE_IMAGE ?? "",
      targetImage: process.env.TARGET_IMAGE ?? "",
    });
    await observed(adapter, manifest);
    writeFileSync(join(temporaryDirectory, "manifest.json"), `${canonical(manifest)}\n`, { mode: 0o600 });
    return;
  }
  if (mode === "validate") {
    const local = validateManifest(json(readFileSync(join(temporaryDirectory, "manifest.json"), "utf8")));
    if (local.runId !== runId || local.attempt !== attemptNumber) fail("manifest run or attempt differs");
    await validateReadback(adapter, local);
    return;
  }
  const manifest = mode === "same-job" ? validateManifest(json(readFileSync(join(temporaryDirectory, "manifest.json"), "utf8"))) :
    await download(adapter, runId, attemptNumber);
  if (!manifest && mode === "independent") {
    const historical = await attempt(adapter, runId, attemptNumber);
    if (historical.status !== "completed") fail("historical deploy attempt is not completed");
    if (await protocolEnabled(adapter, historical.head_sha)) fail("protocol manifest is unavailable");
    const caller: Caller = { mode, runId, attempt: attemptNumber, workflowHead: historical.head_sha };
    if (!process.env.GITHUB_EVENT_PATH || !process.env.GITHUB_EVENT_NAME) fail("authenticated caller event is unavailable");
    validateCallerEvent(json(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")), caller,
      process.env.GITHUB_EVENT_NAME, process.env.GITHUB_REF ?? "");
    if (process.env.GITHUB_OUTPUT) writeFileSync(process.env.GITHUB_OUTPUT, "legacy=true\n", { flag: "a" });
    return;
  }
  if (!manifest) fail("protocol manifest is unavailable");
  if (mode !== "same-job" && mode !== "independent") fail("unknown recovery mode");
  const caller: Caller = { mode, runId, attempt: attemptNumber, workflowHead: mode === "independent" ? manifest.workflowHead : workflowHead };
  if (mode === "same-job") validateSameJobDeadline(process.env.ROLLBACK_DEADLINE_EPOCH ?? "", Math.floor(Date.now() / 1000),
    process.env.ROLLBACK_TARGET_SHA ?? "", manifest);
  if (!process.env.GITHUB_EVENT_PATH || !process.env.GITHUB_EVENT_NAME) fail("authenticated caller event is unavailable");
  validateCallerEvent(json(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")), caller,
    process.env.GITHUB_EVENT_NAME, process.env.GITHUB_REF ?? "");
  const result = await restore(adapter, manifest, caller);
  if (result === "restored") {
    const output = process.env.GITHUB_OUTPUT;
    if (output) writeFileSync(output, `fleet-clear=true\nruntime-target=${manifest.runtimeTarget}\n`, { flag: "a" });
  }
}
if (import.meta.main) main().catch(error => { console.error(recoveryFailureDiagnostic(error)); process.exitCode = 1; });
