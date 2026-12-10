import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";

const action = parse(readFileSync(new URL("../.github/actions/ilert-event/action.yml", import.meta.url), "utf8")) as {
  runs: { steps: Array<{ run: string }> };
};

function runEvent(eventType: "ALERT" | "RESOLVE", curlExit = 0, details = "diagnostic details", httpCode = "200") {
  const directory = mkdtempSync(join(tmpdir(), "postil-ilert-event-"));
  const key = randomBytes(32).toString("hex");
  const jq = join(directory, "jq");
  const curl = join(directory, "curl");
  writeFileSync(jq, '#!/bin/sh\nprintf "%s\\n" "$@" > "$CALLS/jq-args"\nexec /usr/bin/jq "$@"\n');
  writeFileSync(curl, `#!/bin/sh
printf '%s\\n' "$@" > "$CALLS/curl-args"
previous=''
for argument in "$@"; do
  if [ "$previous" = '--data' ] || [ "$previous" = '--data-binary' ]; then
    if [ "$argument" = '@-' ]; then
      cat > "$CALLS/payload"
    else
      cat "\${argument#@}" > "$CALLS/payload"
      printf '%s\\n' "$argument" > "$CALLS/file-input"
    fi
  fi
  previous="$argument"
done
if [ "$CURL_EXIT" -ne 0 ]; then exit "$CURL_EXIT"; fi
printf '%s' "$HTTP_CODE"
`);
  chmodSync(jq, 0o700);
  chmodSync(curl, 0o700);
  const result = spawnSync("bash", ["-c", action.runs.steps[0]!.run], {
    env: {
      NODE_ENV: "test",
      PATH: `${directory}:${process.env.PATH ?? ""}`,
      CALLS: directory,
      CURL_EXIT: String(curlExit),
      HTTP_CODE: httpCode,
      RUNNER_TEMP: directory,
      ILERT_INTEGRATION_KEY: key,
      EVENT_TYPE: eventType,
      SUMMARY: "monitor summary",
      ALERT_KEY: "monitor-key",
      DETAILS: details,
      PRIORITY: "HIGH",
      REQUIRE_DELIVERY: "true",
    },
    encoding: "utf8",
  });
  return { directory, key, result };
}

describe("iLert event action transport", () => {
  test("binds the repository integration secret to every monitor event", () => {
    const workflow = parse(readFileSync(new URL("../.github/workflows/production-monitor.yml", import.meta.url), "utf8")) as {
      jobs: Record<string, { steps: Array<{ uses?: string; env?: Record<string, string> }> }>;
    };
    const events = Object.values(workflow.jobs).flatMap((job) => job.steps)
      .filter((step) => step.uses === "./.github/actions/ilert-event");
    expect(events).toHaveLength(4);
    for (const event of events) {
      expect(event.env?.ILERT_INTEGRATION_KEY).toBe("${{ secrets.ILERT_INTEGRATION_KEY }}");
    }
  });

  test.each([
    ["ALERT", "diagnostic details"],
    ["RESOLVE", ""],
  ] as const)("streams a %s payload without credential argv or files", (eventType, details) => {
    const run = runEvent(eventType, 0, details);
    try {
      expect(run.result.status).toBe(0);
      expect(JSON.parse(readFileSync(join(run.directory, "payload"), "utf8"))).toEqual({
        integrationKey: run.key,
        eventType,
        summary: "monitor summary",
        alertKey: "monitor-key",
        ...(details ? { details } : {}),
        ...(eventType === "ALERT" ? { priority: "HIGH" } : {}),
      });
      expect(readdirSync(run.directory)).not.toContain("file-input");
      expect(readdirSync(run.directory)).not.toContain("ilert-event.json");
      expect(readFileSync(join(run.directory, "jq-args"), "utf8")).not.toContain(run.key);
      expect(readFileSync(join(run.directory, "curl-args"), "utf8")).not.toContain(run.key);
    } finally {
      rmSync(run.directory, { recursive: true, force: true });
    }
  });

  test("reports curl transport failure without leaving a credential file", () => {
    const run = runEvent("ALERT", 7);
    try {
      expect(run.result.status).not.toBe(0);
      expect(JSON.parse(readFileSync(join(run.directory, "payload"), "utf8")).integrationKey).toBe(run.key);
      expect(readdirSync(run.directory)).not.toContain("file-input");
      expect(readdirSync(run.directory)).not.toContain("ilert-event.json");
      expect(readFileSync(join(run.directory, "jq-args"), "utf8")).not.toContain(run.key);
    } finally {
      rmSync(run.directory, { recursive: true, force: true });
    }
  });

  test("fails on an HTTP error and keeps the configured curl retries", () => {
    const run = runEvent("ALERT", 0, "", "503");
    try {
      expect(run.result.status).toBe(1);
      expect(run.result.stdout).toContain("delivery failed with HTTP 503");
      const args = readFileSync(join(run.directory, "curl-args"), "utf8");
      expect(args).toContain("--retry\n3\n");
      expect(args).toContain("--retry-all-errors\n");
    } finally {
      rmSync(run.directory, { recursive: true, force: true });
    }
  });
});
