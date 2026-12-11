import {expect, test} from "bun:test";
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
