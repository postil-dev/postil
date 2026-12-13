import {expect, test} from "bun:test";
import {readFileSync, mkdtempSync, writeFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomBytes} from "node:crypto";

function probe(error: string, succeeds = false, stdoutError = false) {
  return Bun.spawnSync(["bash", "-c", `
    source scripts/probe-managed-runtime.sh
    sleep() { :; }
    flyctl() {
      if [[ "$FIXTURE_STDOUT_ERROR" == 1 ]]; then printf '%s' "$FIXTURE_ERROR"; else printf '%s' "$FIXTURE_ERROR" >&2; fi
      if [[ "$FIXTURE_SUCCESS" == 1 ]]; then printf 'true'; return 0; fi
      return 1
    }
    probe_managed_runtime a1 read-only-probe
  `], {env: {...process.env, FIXTURE_ERROR: error, FIXTURE_SUCCESS: succeeds ? "1" : "0", FIXTURE_STDOUT_ERROR: stdoutError ? "1" : "0"},
    stdout: "pipe", stderr: "pipe"});
}

for (const [error, category] of [
  ["Error: context deadline exceeded", "timeout"],
  ["Error: unauthorized request", "authentication"],
  ["Error: dial tcp: connection refused", "connectivity"],
  ["Error: remote command exited with non-zero exit code", "remote-execution"],
  ["Error: unrecognized provider failure", "unknown"],
  ["Machine not ready, starting: lease unavailable; try again", "starting"],
]) {
  test(`runtime probe classifies ${category} without exposing provider output`, () => {
    const sensitive = randomBytes(32).toString("hex");
    const result = probe(`${error}: ${sensitive}`);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    const diagnostics = result.stderr.toString();
    expect(diagnostics).toContain(`Runtime probe failure category: ${category}.`);
    expect(diagnostics).not.toContain(sensitive);
    expect(diagnostics).not.toContain(error);
    expect(diagnostics.match(/attempt [123]\/3/g)).toHaveLength(3);
  });
}

test("successful runtime output stays exact and normal diagnostics are silent", () => {
  const result = probe("INFO: connected to machine", true);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe("true");
  expect(result.stderr.toString()).toBe("");
});

test("failed stdout is classified without exposing provider payloads", () => {
  const sensitive = randomBytes(32).toString("hex");
  const result = probe(`Error: invalid JSON response from agent ${sensitive}`, false, true);
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("");
  const diagnostics = result.stderr.toString();
  expect(diagnostics).toContain("Runtime probe diagnostic terms: agent invalid json response.");
  expect(diagnostics).not.toContain(sensitive);
  expect(diagnostics).not.toContain("Error:");
});

test("readiness expiry names every pending ID and bounds a hung exec", () => {
  const directory = mkdtempSync(join(tmpdir(), "postil-readiness-test-"));
  try {
    writeFileSync(join(directory, "flyctl"), "#!/bin/bash\nexec sleep 10\n", {mode: 0o700});
    const started = performance.now();
    const result = Bun.spawnSync(["bash", "-c", `
      source scripts/probe-managed-runtime.sh
      wait_for_managed_runtime 1 a1 b2
    `], {env: {...process.env, PATH: `${directory}:${process.env.PATH}`}, stdout: "pipe", stderr: "pipe"});
    expect(result.exitCode).toBe(1);
    expect(performance.now() - started).toBeLessThan(2200);
    expect(result.stderr.toString()).toContain("::error::Runtime readiness expired; machines never accepted exec: a1 b2.");
    expect(result.stderr.toString().match(/::error::/g)).toHaveLength(1);
    expect(result.stdout.toString()).toBe("");
  } finally {
    rmSync(join(directory, "flyctl"));
    rmSync(directory, {recursive: true});
  }
});

test("readiness retries only pending machines and discards successful stdout", () => {
  const result = Bun.spawnSync(["bash", "-c", `
    source scripts/probe-managed-runtime.sh
    timeout() { shift; "$@"; }
    flyctl() { [[ "$3" == a1 ]] && return 0; return 1; }
    sleep() { SECONDS=$((SECONDS + $1)); }
    wait_for_managed_runtime 6 a1 b2
  `], {stdout: "pipe", stderr: "pipe"});
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("machines never accepted exec: b2.");
  expect(result.stdout.toString()).toBe("");
});

test("shared feedback command reports unset, off, on, or other", () => {
  for (const [value, expected] of [[undefined, "unset"], ["0", "off"], ["1", "on"], ["", "other"], ["unexpected", "other"]]) {
    const environment = {...process.env};
    if (value === undefined) delete environment.POSTIL_REVIEW_FEEDBACK_ENABLED;
    else environment.POSTIL_REVIEW_FEEDBACK_ENABLED = value;
    const result = Bun.spawnSync(["bash", "-c", `source scripts/probe-managed-runtime.sh; eval "$MANAGED_FEEDBACK_STATE_COMMAND"`],
      {env: environment, stdout: "pipe", stderr: "pipe"});
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(expected!);
  }
});

test("health check process groups stay aligned with fly.toml", () => {
  const configuration = Bun.TOML.parse(readFileSync("fly.toml", "utf8")) as any;
  const checkedGroups = new Set<string>();
  if (configuration.http_service?.checks?.length) {
    for (const group of configuration.http_service.processes) checkedGroups.add(group);
  }
  for (const service of configuration.services ?? []) {
    if (service.http_checks?.length || service.tcp_checks?.length || service.checks?.length) {
      for (const group of service.processes) checkedGroups.add(group);
    }
  }
  for (const check of Object.values(configuration.checks ?? {}) as any[]) {
    for (const group of check.processes ?? Object.keys(configuration.processes)) checkedGroups.add(group);
  }
  expect([...checkedGroups].sort()).toEqual(["web"]);
});


test("target probe budget stops serial retries before another exec", () => {
  const result = Bun.spawnSync(["bash", "-c", `
    source scripts/probe-managed-runtime.sh
    timeout() { shift; "$@"; }
    flyctl() { printf 'CALLED' >&2; return 1; }
    sleep() { SECONDS=$((SECONDS + $1)); }
    MANAGED_RUNTIME_PROBE_DEADLINE=$((SECONDS + 1))
    probe_managed_runtime a1 true
  `], {stdout: "pipe", stderr: "pipe"});
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("Managed runtime verification budget expired.");
  expect(result.stderr.toString().match(/attempt/g)).toHaveLength(1);
  expect(result.stderr.toString()).not.toContain("CALLED");
});


const healthFixture = (checks: unknown[] = []) => JSON.stringify([{
  id: "a0", state: "started", host_status: "ok",
  config: {metadata: {fly_platform_version: "v2", fly_process_group: "web"}}, checks,
}]);

test("health predicate stays quiet while checks are missing", () => {
  const result = Bun.spawnSync(["bash", "-c", `
    source scripts/probe-managed-runtime.sh
    managed_runtime_health_failures
  `], {stdin: Buffer.from(healthFixture()), stdout: "pipe", stderr: "pipe"});
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe("");
});

test("health retries quietly and passes when checks appear within budget", () => {
  const result = Bun.spawnSync(["bash", "-c", `
    set -euo pipefail
    source scripts/probe-managed-runtime.sh
    machines='${healthFixture()}'
    sleep() { [[ "$1" == 5 ]]; SECONDS=$((SECONDS + $1)); }
    read_deploy_machines() { printf '%s' '${healthFixture([{status: "passing"}])}'; }
    wait_for_managed_runtime_health 10
  `], {stdout: "pipe", stderr: "pipe"});
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe("");
});

test("health only reports group, field and machine IDs after its budget expires", () => {
  const result = Bun.spawnSync(["bash", "-c", `
    set -euo pipefail
    source scripts/probe-managed-runtime.sh
    machines='${healthFixture()}'
    SECONDS=0
    sleep() { SECONDS=$((SECONDS + $1)); }
    read_deploy_machines() { printf '%s' '${healthFixture()}'; }
    report_managed_runtime_health() {
      [[ "$SECONDS" == 9 ]] || exit 99
      unset -f report_managed_runtime_health
      source scripts/probe-managed-runtime.sh
      report_managed_runtime_health
    }
    wait_for_managed_runtime_health 10
  `], {stdout: "pipe", stderr: "pipe"});
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe("::error::Managed group web field checks.length failed on machines: a0.\n");
});

test("jq failure reports a fixed health evaluation error without raw diagnostics", () => {
  const result = Bun.spawnSync(["bash", "-c", `
    source scripts/probe-managed-runtime.sh
    machines='invalid json'
    wait_for_managed_runtime_health 10
  `], {stdout: "pipe", stderr: "pipe"});
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe("::error::Managed runtime health evaluation failed.\n");
});

test("health fleet refresh is bounded by the remaining health time", () => {
  const result = Bun.spawnSync(["bash", "-c", `
    source scripts/probe-managed-runtime.sh
    machines='${healthFixture()}'
    sleep() { SECONDS=$((SECONDS + $1)); }
    timeout() { [[ "$1" == 2s ]] || exit 99; return 124; }
    read_deploy_machines() { exit 98; }
    wait_for_managed_runtime_health 7
  `], {stdout: "pipe", stderr: "pipe"});
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toBe("::error::Managed runtime health fleet read failed.\n");
  expect(result.stdout.toString()).toBe("");
});

for (const [group, state, host, checks, expected] of [
  ["web", "started", "ok", [], 1],
  ["worker", "started", "ok", [], 0],
  ["monitor", "started", "ok", [], 0],
  ["web", "started", "ok", [{status: "critical"}], 1],
  ["web", "started", "ok", [{status: "passing"}], 0],
  ["worker", "stopped", "ok", [], 1],
  ["monitor", "started", "degraded", [], 1],
] as const) {
  test(`health predicate evaluates ${group}/${state}/${host}/${JSON.stringify(checks)}`, () => {
    const machines = JSON.parse(healthFixture());
    Object.assign(machines[0], {state, host_status: host, checks});
    machines[0].config.metadata.fly_process_group = group;
    const result = Bun.spawnSync(["bash", "-c", `
      source scripts/probe-managed-runtime.sh
      managed_runtime_health_failures
    `], {stdin: Buffer.from(JSON.stringify(machines)), stdout: "pipe", stderr: "pipe"});
    expect(result.exitCode).toBe(expected);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toBe("");
  });
}

for (const budget of [0, 1, 2]) {
  test(`health refreshes before failure with a ${budget} second budget`, () => {
    const result = Bun.spawnSync(["bash", "-c", `
      set -euo pipefail
      source scripts/probe-managed-runtime.sh
      machines='${healthFixture()}'
      sleep() { (( $1 < ${budget} )); SECONDS=$((SECONDS + $1)); }
      read_deploy_machines() { [[ "$1" == active ]]; printf '%s' '${healthFixture([{status: "passing"}])}'; }
      wait_for_managed_runtime_health ${budget}
    `], {stdout: "pipe", stderr: "pipe"});
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toBe("");
  });
}

test("final health refresh is bounded to 15 seconds and re-evaluates jq failures", () => {
  const result = Bun.spawnSync(["bash", "-c", `
    source scripts/probe-managed-runtime.sh
    machines='${healthFixture()}'
    timeout() { [[ "$1" == 15s ]] || exit 99; shift; "$@"; }
    read_deploy_machines() { printf 'invalid json'; }
    wait_for_managed_runtime_health 0
  `], {stdout: "pipe", stderr: "pipe"});
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe("::error::Managed runtime health evaluation failed.\n");
});

const invalidBudgets = ["08", "09", "099", "-1", "1e3", "", "121", "invalid", "18446744073709551616"];
for (const kind of ["HEALTH", "READINESS"] as const) {
  for (const value of [...invalidBudgets, "0", "8", "60", "120"]) {
    const accepted = !invalidBudgets.includes(value) && (kind === "HEALTH" || value !== "0");
    test(`${kind} budget ${JSON.stringify(value)} exits ${accepted ? 0 : 1}`, () => {
      const result = Bun.spawnSync(["bash", "-c", `
        set -euo pipefail
        source scripts/probe-managed-runtime.sh
        managed_runtime_health_failures() { return 0; }
        timeout() { return 0; }
        if [[ "$FIXTURE_KIND" == HEALTH ]]; then
          machines='[]'
          wait_for_managed_runtime_health "$MANAGED_RUNTIME_HEALTH_SECONDS"
        else
          wait_for_managed_runtime "$MANAGED_RUNTIME_READINESS_SECONDS" a1
        fi
      `], {env: {...process.env, FIXTURE_KIND: kind, [`MANAGED_RUNTIME_${kind}_SECONDS`]: value}, stdout: "pipe", stderr: "pipe"});
      expect(result.exitCode).toBe(accepted ? 0 : 1);
      expect(result.stdout.toString()).toBe("");
      expect(result.stderr.toString()).toBe(accepted ? "" : `::error::MANAGED_RUNTIME_${kind}_SECONDS must be a canonical decimal integer from ${kind === "HEALTH" ? "0" : "1"} to 120 seconds${kind === "READINESS" ? "; machine IDs are required." : "."}\n`);
    });
  }
}

for (const value of ["08", "09", "099", "-1", "1e3", "", "invalid", "9223372036854775808", "18446744073709551616", "0", "8", "60", "120", "9223372036854775807"]) {
  const valid = /^(0|[1-9][0-9]*)$/.test(value) && BigInt(value) <= 9223372036854775807n;
  test(`probe deadline ${JSON.stringify(value)} validates before arithmetic`, () => {
    const result = Bun.spawnSync(["bash", "-c", `
      set -euo pipefail
      source scripts/probe-managed-runtime.sh
      SECONDS=0
      timeout() { return 0; }
      probe_managed_runtime a1 true
    `], {env: {...process.env, MANAGED_RUNTIME_PROBE_DEADLINE: value}, stdout: "pipe", stderr: "pipe"});
    expect(result.exitCode).toBe(valid && value !== "0" ? 0 : 1);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toBe(!valid
      ? "::error::MANAGED_RUNTIME_PROBE_DEADLINE must be a canonical decimal integer from 0 to 9223372036854775807 seconds.\n"
      : value === "0" ? "::error::Managed runtime verification budget expired.\n" : "");
  });
}
