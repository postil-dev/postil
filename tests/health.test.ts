import { beforeEach, describe, expect, mock, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

import { CANARY_FINALIZER_BUDGETS } from "../scripts/reconcile-ilert-alert-stream";

let queryCount = 0;
let queryImpl: (text: string) => Promise<unknown>;

mock.module("@/lib/db", () => ({
  getPool: () => ({
    query: async (text: string) => {
      queryCount += 1;
      return queryImpl(text);
    },
  }),
}));

const livenessRoute = await import("@/app/api/health/route");
const dependenciesRoute = await import("@/app/api/health/dependencies/route");
const monitorRoute = await import("@/app/api/health/monitor/route");

beforeEach(() => {
  queryCount = 0;
  queryImpl = async () => ({ rows: [{ ok: 1 }] });
});

describe("/api/health", () => {
  test("is cheap process liveness and does not need database configuration", async () => {
    const previousBootProbe = process.env.POSTIL_BOOT_PROBE;
    const previousDatabaseUrl = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    delete process.env.POSTIL_BOOT_PROBE;

    try {
      const response = await livenessRoute.GET();

      expect(response.status).toBe(200);
      expect(response.headers.has("x-postil-boot-probe")).toBe(false);
      expect(await response.json()).toEqual({ ok: true, service: "web" });
      expect(queryCount).toBe(0);
    } finally {
      restoreEnvironmentVariable("DATABASE_URL", previousDatabaseUrl);
      restoreEnvironmentVariable("POSTIL_BOOT_PROBE", previousBootProbe);
    }
  });

  test("echoes the build boot-probe nonce only after instrumentation marks readiness", async () => {
    const previousBootProbe = process.env.POSTIL_BOOT_PROBE;
    const previousBootProbeReady = process.env.POSTIL_BOOT_PROBE_READY;
    delete process.env.POSTIL_BOOT_PROBE_READY;
    process.env.POSTIL_BOOT_PROBE = "probe-123";
    try {
      const unregisteredResponse = await livenessRoute.GET();
      expect(unregisteredResponse.headers.has("x-postil-boot-probe")).toBe(false);

      process.env.POSTIL_BOOT_PROBE_READY = "probe-123";
      const response = await livenessRoute.GET();

      expect(response.headers.get("x-postil-boot-probe")).toBe("probe-123");
      expect(await response.json()).toEqual({ ok: true, service: "web" });
    } finally {
      restoreEnvironmentVariable("POSTIL_BOOT_PROBE", previousBootProbe);
      restoreEnvironmentVariable("POSTIL_BOOT_PROBE_READY", previousBootProbeReady);
    }
  });

  test("does not import the database module", async () => {
    const source = await readFile(
      new URL("../src/app/api/health/route.ts", import.meta.url),
      "utf8",
    );

    expect(source).not.toContain("@/lib/db");
    expect(source).not.toMatch(/\bget(Db|Pool)\b/);
  });
});

function restoreEnvironmentVariable(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe("/api/health/dependencies", () => {
  test("returns 200 when the database probe succeeds", async () => {
    queryImpl = async (text: string) => {
      expect(text).toBe("SELECT 1");
      return { rows: [{ ok: 1 }] };
    };

    const response = await dependenciesRoute.GET();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, database: "up" });
    expect(queryCount).toBe(1);
  });

  test("returns 503 when the database probe fails", async () => {
    queryImpl = async () => {
      throw new Error("database unavailable");
    };

    const response = await dependenciesRoute.GET();

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      ok: false,
      database: "down",
      error: "database health check failed",
    });
    expect(queryCount).toBe(1);
  });
});

describe("/api/health/monitor", () => {
  test("discloses disabled delivery while still requiring process and collection freshness", async () => {
    const previous = process.env.POSTIL_MONITOR_HEARTBEAT_ENABLED;
    process.env.POSTIL_MONITOR_HEARTBEAT_ENABLED = "0";
    try {
      for (const [processAge, collectionAge, status] of [
        ["30", "45", 200], ["901", "45", 503], ["30", "2147483647", 503],
      ] as const) {
        queryImpl = async () => ({ rows: [{
          process_age_seconds: processAge,
          collection_age_seconds: collectionAge,
          heartbeat_delivery_age_seconds: "2147483647",
        }] });
        const response = await monitorRoute.GET();
        expect(response.status).toBe(status);
        expect((await response.json()).monitor.heartbeatDelivery).toBe("disabled");
      }
      queryImpl = async () => { throw new Error("unavailable"); };
      const response = await monitorRoute.GET();
      expect(response.status).toBe(503);
      expect((await response.json()).monitor.heartbeatDelivery).toBe("disabled");
      process.env.POSTIL_MONITOR_HEARTBEAT_ENABLED = "off";
      expect((await monitorRoute.GET()).status).toBe(503);
    } finally {
      restoreEnvironmentVariable("POSTIL_MONITOR_HEARTBEAT_ENABLED", previous);
    }
  });

  test("reports healthy only when process, collection, and heartbeat delivery are fresh", async () => {
    queryImpl = async (text: string) => {
      expect(text).toContain("component = 'monitor'");
      expect(text).toContain("last_completed_at");
      expect(text).toContain("component = 'monitor-heartbeat-delivery'");
      return {
        rows: [
          {
            process_age_seconds: "30",
            collection_age_seconds: "45",
            heartbeat_delivery_age_seconds: "60",
          },
        ],
      };
    };

    const response = await monitorRoute.GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      ok: true,
      monitor: {
        process: "up",
        collection: "up",
        heartbeatDelivery: "up",
      },
    });
    expect(queryCount).toBe(1);
  });

  test("distinguishes stale and missing monitor evidence", async () => {
    queryImpl = async () => ({
      rows: [
        {
          process_age_seconds: "901",
          collection_age_seconds: "2147483647",
          heartbeat_delivery_age_seconds: "900",
        },
      ],
    });

    const response = await monitorRoute.GET();

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      ok: false,
      monitor: {
        process: "stale",
        collection: "missing",
        heartbeatDelivery: "stale",
      },
    });
  });

  test("fails closed without disclosing database errors", async () => {
    queryImpl = async () => {
      throw new Error("private database endpoint");
    };

    const response = await monitorRoute.GET();

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      ok: false,
      monitor: {
        process: "unknown",
        collection: "unknown",
        heartbeatDelivery: "unknown",
      },
    });
  });
});

describe("production monitor workflow", () => {
  test("owns a bounded, accurately disclosed iLert webhook reconciliation canary", async () => {
    const source = await readFile(
      new URL("../.github/workflows/production-monitor.yml", import.meta.url),
      "utf8",
    );
    const workflow = parse(source) as {
      jobs: Record<
        string,
        {
          if?: string;
          name?: string;
          needs?: string | string[];
          outputs?: Record<string, string>;
          "timeout-minutes"?: number;
          steps?: Array<{
            "continue-on-error"?: boolean;
            env?: Record<string, string>;
            id?: string;
            if?: string;
            name?: string;
            run?: string;
            "timeout-minutes"?: number;
            uses?: string;
            with?: Record<string, string>;
          }>;
        }
      >;
    };
    expect(source).toContain("reconcile_alert_stream:");
    expect(source).toContain(
      "description: Verify the configured iLert webhook action and send then resolve a HIGH-priority production test alert; it can invoke the escalation path; cannot be combined with test_alert",
    );
    const architecture = await readFile(
      new URL("../ARCHITECTURE.md", import.meta.url),
      "utf8",
    );
    expect(architecture).toContain(
      "HIGH-priority production test alert that can invoke the escalation path",
    );
    expect(architecture).toContain(
      "A `cleaned` handoff means the\nprimary canary also proves the exact persisted `alert-resolved` receiver event.",
    );
    expect(architecture).toContain(
      "A cleaned handoff still performs this\nmanagement sweep to resolve a delayed Event API duplicate.",
    );
    expect(source).toContain(
      "but this job still sweeps iLert management inventory for a delayed Event",
    );
    expect(source).toContain(
      "      test_alert:\n        description: Send a HIGH-priority test alert only after production checks pass, then attempt to resolve it; it can invoke the escalation path; cannot be combined with reconcile_alert_stream",
    );
    expect(source).toContain("POSTIL_ILERT_CANARY_RUN_ATTEMPT");
    const alertStream = workflow.jobs["alert-stream"];
    expect(alertStream?.needs).toEqual(["deployment-trust", "smoke", "release-recovery"]);
    const setupAndSecretLoadBudgetMinutes = 4;
    const runnerHeadroomMinutes = 8;
    expect(alertStream?.name).toBe("Verify iLert webhook delivery");
    expect(alertStream?.if).toBe(
      "${{ always() && needs.deployment-trust.outputs.trusted == 'true' && inputs.reconcile_alert_stream == true && vars.POSTIL_ILERT_CANARY_SWEEP_ENABLED == 'true' && needs.smoke.result == 'success' && needs.release-recovery.result == 'success' && (github.event_name != 'workflow_dispatch' || github.ref == 'refs/heads/main') }}",
    );
    expect(alertStream?.outputs).toMatchObject({
      "alert-submitted": "${{ steps.canary.outputs.alert_submitted }}",
      "producer-attempt": "${{ steps.canary.outputs.producer_attempt }}",
    });
    expect(alertStream?.steps?.map((step) => step.name)).toContain(
      "Preview iLert alert-stream configuration",
    );
    expect(alertStream?.steps?.map((step) => step.name)).toContain(
      "Verify the attempt-specific iLert webhook canary",
    );
    const preview = alertStream?.steps?.find(
      (step) => step.name === "Preview iLert alert-stream configuration",
    );
    const canary = alertStream?.steps?.find(
      (step) => step.name === "Verify the attempt-specific iLert webhook canary",
    );
    const alertStreamSetupSteps = (alertStream?.steps ?? []).slice(0, 4);
    expect(alertStreamSetupSteps.map((step) => step["timeout-minutes"])).toEqual([1, 1, 1, 1]);
    expect(alertStreamSetupSteps.reduce(
      (total, step) => total + (step["timeout-minutes"] ?? 0),
      0,
    )).toBe(setupAndSecretLoadBudgetMinutes);
    expect(boundedStepMinutes(preview)).toBe(7);
    expect(boundedStepMinutes(canary)).toBe(13);
    expect(canary?.env).toMatchObject({
      POSTIL_ILERT_CANARY_RUN_ATTEMPT: "${{ github.run_attempt }}",
      POSTIL_ILERT_CANARY_RUN_ID: "${{ github.run_id }}",
      POSTIL_ILERT_RECEIVER_ORIGIN: "https://postil.dev",
    });
    const inJobFinalizer = alertStream?.steps?.find(
      (step) => step.name === "Resolve and stabilize the current iLert canary before job exit",
    );
    const cleanupIndex = alertStream?.steps?.indexOf(inJobFinalizer!) ?? -1;
    const canaryIndex = alertStream?.steps?.indexOf(canary!) ?? -1;
    expect(cleanupIndex).toBeGreaterThan(canaryIndex);
    expect(boundedStepMinutes(inJobFinalizer)).toBe(4);
    expect(inJobFinalizer?.if).toBe(
      "${{ always() && steps.canary.outcome != 'skipped' }}",
    );
    expect(alertStream?.["timeout-minutes"]).toBeGreaterThanOrEqual(
      setupAndSecretLoadBudgetMinutes +
        (alertStream?.steps ?? []).reduce(
          (total, step) => total + boundedStepMinutes(step),
          0,
        ) +
        runnerHeadroomMinutes,
    );
    expect(alertStream?.["timeout-minutes"]! - (
      setupAndSecretLoadBudgetMinutes +
      (alertStream?.steps ?? []).slice(0, cleanupIndex).reduce(
        (total, step) => total + boundedStepMinutes(step),
        0,
      )
    )).toBeGreaterThanOrEqual(boundedStepMinutes(inJobFinalizer) + runnerHeadroomMinutes);
    expect(inJobFinalizer?.run).not.toContain(" --canary");
    expect(inJobFinalizer?.env).toMatchObject({
      POSTIL_ILERT_CANARY_ALERT_SUBMITTED: "${{ steps.canary.outputs.alert_submitted }}",
      POSTIL_ILERT_CANARY_RUN_ATTEMPT: "${{ github.run_attempt }}",
      POSTIL_ILERT_CANARY_SWEEP_ATTEMPT: "${{ github.run_attempt }}",
      POSTIL_ILERT_CANARY_RUN_ID: "${{ github.run_id }}",
    });
    const finalizer = workflow.jobs["alert-stream-finalize"];
    expect(finalizer?.needs).toEqual(["deployment-trust", "alert-stream"]);
    expect(finalizer?.["timeout-minutes"]).toBe(11);
    expect(finalizer?.if).toBe(
      "${{ always() && needs.deployment-trust.outputs.trusted == 'true' && inputs.reconcile_alert_stream == true && needs.alert-stream.result != 'skipped' && (github.event_name != 'workflow_dispatch' || github.ref == 'refs/heads/main') }}",
    );
    expect(finalizer?.name).toBe("Finalize iLert webhook canary cleanup");
    const finalizerCleanup = finalizer?.steps?.find(
      (step) => step.name === "Resolve and stabilize the reconstructible iLert canary",
    );
    expect(finalizerCleanup?.run).toContain("timeout 4m bun run scripts/reconcile-ilert-alert-stream.ts --finalize-canary");
    const finalizerCleanupIndex = finalizer?.steps?.indexOf(finalizerCleanup!) ?? -1;
    const finalizerSetupSteps = (finalizer?.steps ?? []).slice(0, finalizerCleanupIndex);
    const finalizerSetupBudgetMinutes = finalizerSetupSteps.reduce(
      (total, step) => total + (step["timeout-minutes"] ?? 0),
      0,
    );
    const finalizerHeadroomMinutes = 2;
    expect(finalizerCleanupIndex).toBe((finalizer?.steps?.length ?? 0) - 1);
    expect(finalizerSetupSteps).toHaveLength(3);
    expect(finalizerSetupSteps.map((step) => step["timeout-minutes"])).toEqual([1, 1, 1]);
    expect(finalizerSetupBudgetMinutes).toBe(3);
    expect(boundedStepMinutes(finalizerCleanup)).toBe(4);
    expect(
      finalizerSetupBudgetMinutes +
        boundedStepMinutes(finalizerCleanup) +
        finalizerHeadroomMinutes,
    ).toBeLessThan(finalizer?.["timeout-minutes"] ?? 0);
    expect(finalizer?.steps?.find(
      (step) => step.name === "Resolve and stabilize the reconstructible iLert canary",
    )?.env).toMatchObject({
      POSTIL_ILERT_CANARY_ALERT_SUBMITTED:
        "${{ needs.alert-stream.outputs.alert-submitted }}",
      POSTIL_ILERT_CANARY_RUN_ATTEMPT:
        "${{ needs.alert-stream.outputs.producer-attempt || github.run_attempt }}",
      POSTIL_ILERT_CANARY_SWEEP_ATTEMPT: "${{ github.run_attempt }}",
      POSTIL_ILERT_CANARY_RUN_ID: "${{ github.run_id }}",
    });
    const finalizerAttempt = finalizer?.steps?.find(
      (step) => step.name === "Resolve and stabilize the reconstructible iLert canary",
    )?.env?.POSTIL_ILERT_CANARY_RUN_ATTEMPT;
    expect(resolveFinalizerAttempt(finalizerAttempt, "1", "2")).toBe("1");
    expect(resolveFinalizerAttempt(finalizerAttempt, "", "2")).toBe("2");
    for (const job of [alertStream, finalizer]) {
      expect(job?.steps?.find((step) => step.uses?.startsWith("actions/checkout@"))?.with)
        .toMatchObject({ ref: "${{ github.sha }}" });
    }
    const expectScopedSecretLoads = (
      job: typeof alertStream,
      expectedSecrets: string[],
    ) => {
      const scopedSecretLoads = job?.steps?.filter((step) => step.with?.["secret-name"]);
      expect(scopedSecretLoads?.map((step) => step.with?.["secret-name"])).toEqual(expectedSecrets);
      expect(scopedSecretLoads?.every((step) =>
        step.uses === "Infisical/secrets-action@6cd3f7c0e4cc0d2395ee4ef414eb6eeb5d3e73db" &&
        typeof step.with?.["secret-path"] === "string",
      )).toBe(true);
    };
    expectScopedSecretLoads(alertStream, ["ILERT_API_KEY", "POSTIL_ILERT_WEBHOOK_SECRET"]);
    expectScopedSecretLoads(finalizer, ["ILERT_API_KEY"]);
    for (const job of [alertStream, finalizer]) {
      const managementLoad = job?.steps?.find((step) =>
        step.with?.["secret-name"] === "ILERT_API_KEY"
      );
      expect(managementLoad?.with?.["identity-id"])
        .toBe("${{ secrets.INFISICAL_ILERT_MACHINE_IDENTITY_ID }}");
    }
    expect(finalizer?.steps?.filter((step) => step.with?.["secret-name"])
      .every((step) => step.if === undefined)).toBe(true);
    expect(workflow.jobs.notify?.if).toBe(
      "${{ always() && needs.deployment-trust.outputs.trusted == 'true' && (needs.smoke.result == 'failure' || needs.release-recovery.result == 'failure' || needs.release-recovery.result == 'cancelled' || (inputs.test_alert == true && needs.smoke.result == 'success' && needs.release-recovery.result == 'success')) && (github.event_name != 'workflow_dispatch' || github.ref == 'refs/heads/main') }}",
    );
    expect(workflow.jobs.notify?.steps?.some((step) => step.with?.["secret-name"] === "ILERT_INTEGRATION_KEY"))
      .toBe(false);
    expect(workflow.jobs.notify?.steps?.find((step) => step.name === "Send ilert event"))
      .toMatchObject({
        uses: "./.github/actions/ilert-event",
        env: { ILERT_INTEGRATION_KEY: "${{ secrets.ILERT_INTEGRATION_KEY }}" },
        with: { "require-delivery": true },
      });
    expect(workflow.jobs.resolve?.if).toBe(
      "${{ needs.deployment-trust.outputs.trusted == 'true' && needs.smoke.result == 'success' && (github.event_name != 'workflow_dispatch' || github.ref == 'refs/heads/main') && (github.event_name != 'workflow_dispatch' || inputs.reconcile_alert_stream != true) && inputs.test_alert != true }}",
    );
  });

  test("finalizes only a successful manual test alert after notification settles", async () => {
    const workflow = parse(await readFile(
      new URL("../.github/workflows/production-monitor.yml", import.meta.url),
      "utf8",
    )) as {
      jobs: Record<string, {
        if?: string;
        needs?: string[];
        "timeout-minutes"?: number;
        steps: Array<{
          name?: string;
          uses?: string;
          "timeout-minutes"?: number;
          with?: Record<string, unknown>;
        }>;
      }>;
    };
    const notify = workflow.jobs.notify!;
    const finalizer = workflow.jobs["resolve-test-alert"]!;
    expect(finalizer.needs).toEqual(["deployment-trust", "smoke", "release-recovery", "notify"]);
    expect(finalizer.if).toBe(
      "${{ always() && needs.deployment-trust.outputs.trusted == 'true' && github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && inputs.test_alert == true && needs.smoke.result == 'success' && needs.release-recovery.result == 'success' }}",
    );
    expect(finalizer.if).not.toContain("needs.notify.result == 'success'");
    expect(finalizer["timeout-minutes"]).toBe(5);
    expect(finalizer.steps.map((step) => step["timeout-minutes"])).toEqual([1, 2]);
    expect(finalizer.steps.filter((step) => step.with?.["secret-name"])).toHaveLength(0);
    const notification = notify.steps.find((step) => step.name === "Send ilert event")!;
    const resolution = finalizer.steps.find((step) => step.name === "Resolve ilert test alert")!;
    expect(notification.with?.["alert-key"]).toContain("postil-production-monitor-test");
    expect(resolution).toMatchObject({
      uses: "./.github/actions/ilert-event",
      env: { ILERT_INTEGRATION_KEY: "${{ secrets.ILERT_INTEGRATION_KEY }}" },
      with: {
        "event-type": "RESOLVE",
        "alert-key": "postil-production-monitor-test",
        "require-delivery": true,
      },
    });
    expect(resolution.with?.["alert-key"]).not.toBe("postil-production-monitor");
    expect(workflow.jobs.resolve!.if).toContain("inputs.test_alert != true");
  });

  test("routes manual test alerts only when their own resolver can run", async () => {
    const workflow = parse(await readFile(
      new URL("../.github/workflows/production-monitor.yml", import.meta.url),
      "utf8",
    )) as {
      jobs: Record<string, {
        if: string;
        steps: Array<{ name?: string; with?: Record<string, string> }>;
      }>;
    };
    const alertKey = workflow.jobs.notify!.steps.find((step) =>
      step.name === "Send ilert event"
    )!.with!["alert-key"];
    expect(alertKey).toBeDefined();
    for (const [smoke, release, notification, resolution, key] of [
      ["cancelled", "success", false, false, null],
      ["failure", "success", true, false, "postil-production-monitor"],
      ["success", "failure", true, false, "postil-release-recovery"],
      ["success", "cancelled", true, false, "postil-release-recovery"],
      ["cancelled", "failure", true, false, "postil-release-recovery"],
      ["success", "success", true, true, "postil-production-monitor-test"],
    ] as const) {
      const context = {
        needs: {
          deploymentTrust: { outputs: { trusted: "true" } },
          smoke: { result: smoke },
          releaseRecovery: { result: release },
        },
        inputs: { test_alert: true },
        github: { event_name: "workflow_dispatch", ref: "refs/heads/main" },
      };
      const sends = evaluateMonitorExpression(workflow.jobs.notify!.if, context);
      const resolves = evaluateMonitorExpression(
        workflow.jobs["resolve-test-alert"]!.if,
        context,
      );
      expect(sends).toBe(notification);
      expect(resolves).toBe(resolution);
      expect(sends ? evaluateMonitorExpression(alertKey!, context) : null).toBe(key);
    }
  });

  test("resolves an accepted test alert after its response is lost without closing production", async () => {
    const workflow = parse(await readFile(
      new URL("../.github/workflows/production-monitor.yml", import.meta.url),
      "utf8",
    )) as {
      jobs: Record<string, { steps: Array<{ name?: string; with?: Record<string, string | boolean> }> }>;
    };
    const action = parse(await readFile(
      new URL("../.github/actions/ilert-event/action.yml", import.meta.url),
      "utf8",
    )) as { runs: { steps: Array<{ run: string }> } };
    const notification = workflow.jobs.notify!.steps.find((step) => step.name === "Send ilert event")!;
    const resolution = workflow.jobs["resolve-test-alert"]!.steps.find(
      (step) => step.name === "Resolve ilert test alert",
    )!;
    const workingDirectory = mkdtempSync(join(tmpdir(), "postil-test-alert-"));
    const eventsFile = join(workingDirectory, "events.ndjson");
    const integrationIdentity = randomUUID();
    const testKey = resolution.with!["alert-key"] as string;
    const notificationKey = notification.with!["alert-key"] as string;
    expect(notificationKey).toContain(testKey);
    const curl = join(workingDirectory, "curl");
    writeFileSync(curl, `#!/usr/bin/env bash
set -euo pipefail
payload="$RUNNER_TEMP/event-payload"
cat > "$payload"
jq -c . "$payload" >> "${eventsFile}"
if jq -e '.eventType == "ALERT"' "$payload" >/dev/null; then
  printf '500'
else
  printf '202'
fi
`);
    chmodSync(curl, 0o700);
    const runEvent = (eventType: string, summary: string, alertKey: string, required: boolean) =>
      spawnSync("bash", ["-c", action.runs.steps[0]!.run], {
        cwd: workingDirectory,
        env: {
          ...process.env,
          PATH: `${workingDirectory}:${process.env.PATH ?? ""}`,
          GITHUB_STEP_SUMMARY: join(workingDirectory, "summary"),
          RUNNER_TEMP: workingDirectory,
          ILERT_INTEGRATION_KEY: integrationIdentity,
          EVENT_TYPE: eventType,
          SUMMARY: summary,
          ALERT_KEY: alertKey,
          DETAILS: "",
          PRIORITY: "HIGH",
          REQUIRE_DELIVERY: String(required),
        },
        encoding: "utf8",
      });
    try {
      const alert = runEvent("ALERT", "Postil production monitor test alert", testKey, true);
      expect(alert.status).toBe(1);
      const resolved = runEvent(
        String(resolution.with!["event-type"]),
        String(resolution.with!["summary"]),
        testKey,
        resolution.with!["require-delivery"] === true,
      );
      expect(resolved.status).toBe(0);
      const events = (await readFile(eventsFile, "utf8")).trim().split("\n").map(
        (line) => JSON.parse(line) as { integrationKey: string; eventType: string; alertKey: string },
      );
      expect(events.map(({ eventType, alertKey }) => ({ eventType, alertKey }))).toEqual([
        { eventType: "ALERT", alertKey: testKey },
        { eventType: "RESOLVE", alertKey: testKey },
      ]);
      expect(events.every((event) => event.integrationKey === integrationIdentity)).toBe(true);
      const openAlerts = new Set(["postil-production-monitor"]);
      for (const event of events) {
        if (event.eventType === "ALERT") openAlerts.add(event.alertKey);
        if (event.eventType === "RESOLVE") openAlerts.delete(event.alertKey);
      }
      expect([...openAlerts]).toEqual(["postil-production-monitor"]);
    } finally {
      rmSync(workingDirectory, { recursive: true, force: true });
    }
  });

  test("fits finalizer cleanup inside GitHub's cancellation grace", async () => {
    const source = await readFile(
      new URL("../.github/workflows/production-monitor.yml", import.meta.url),
      "utf8",
    );
    const workflow = parse(source) as {
      jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }>;
    };
    const cleanupCommands = ["alert-stream", "alert-stream-finalize"].map((jobName) =>
      workflow.jobs[jobName]?.steps.find((step) =>
        step.run?.includes("--finalize-canary")
      )?.run
    );
    expect(CANARY_FINALIZER_BUDGETS.discoveryMs +
      CANARY_FINALIZER_BUDGETS.terminalValidationMs +
      CANARY_FINALIZER_BUDGETS.cleanupMs).toBe(CANARY_FINALIZER_BUDGETS.operationMs);
    expect(CANARY_FINALIZER_BUDGETS.shellMs - CANARY_FINALIZER_BUDGETS.operationMs)
      .toBeGreaterThanOrEqual(30_000);
    expect(CANARY_FINALIZER_BUDGETS.cancellationGraceMs - CANARY_FINALIZER_BUDGETS.shellMs)
      .toBeGreaterThanOrEqual(60_000);
    expect(cleanupCommands).toEqual([
      "timeout 4m bun run scripts/reconcile-ilert-alert-stream.ts --finalize-canary",
      "timeout 4m bun run scripts/reconcile-ilert-alert-stream.ts --finalize-canary",
    ]);
    expect(boundedStepMinutes({ run: cleanupCommands[0] }) * 60_000)
      .toBe(CANARY_FINALIZER_BUDGETS.shellMs);
  });

  test("prevents non-main manual dispatches from loading production credentials or local actions", async () => {
    const source = await readFile(
      new URL("../.github/workflows/production-monitor.yml", import.meta.url),
      "utf8",
    );
    const workflow = parse(source) as {
      jobs: Record<string, {
        if?: string;
        steps?: Array<{
          env?: Record<string, string>;
          uses?: string;
          with?: Record<string, string>;
        }>;
      }>;
    };
    const protectedJobs = Object.entries(workflow.jobs).filter(([, job]) =>
      JSON.stringify(job).includes("secrets.") ||
      job.steps?.some((step) =>
        step.uses?.startsWith("Infisical/secrets-action@") ||
        step.uses === "./.github/actions/ilert-event"
      )
    );
    expect(protectedJobs.map(([name]) => name).sort()).toEqual([
      "alert-stream",
      "alert-stream-finalize",
      "canary-orphan-sweep",
      "notify",
      "release-recovery",
      "resolve",
      "resolve-release-recovery",
      "resolve-test-alert",
      "smoke",
    ]);
    for (const [name, job] of protectedJobs) {
      expect(job.if).toContain("needs.deployment-trust.outputs.trusted == 'true'");
      if (name === "release-recovery") {
        expect(job.if).toContain("github.event_name == 'workflow_dispatch' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
        continue;
      }
      if (name === "resolve-release-recovery") {
        expect(job.if).toBe("${{ always() && needs.deployment-trust.outputs.trusted == 'true' && needs.release-recovery.result == 'success' && needs.release-recovery.outputs.fleet-clear == 'true' }}");
        continue;
      }
      expect(job.if).toContain("github.ref == 'refs/heads/main'");
      if (name !== "resolve-test-alert") {
        expect(job.if).toContain("github.event_name != 'workflow_dispatch' || github.ref == 'refs/heads/main'");
      }
    }

    const deploySource = await readFile(
      new URL("../.github/workflows/deploy.yml", import.meta.url),
      "utf8",
    );
    const deploy = parse(deploySource) as {
      on: Record<string, unknown>;
      jobs: Record<string, { if?: string }>;
    };
    expect(Object.keys(deploy.on)).toEqual(["workflow_dispatch"]);
    expect(Object.keys(deploy.jobs)).toEqual(["runtime-diagnostics", "deploy"]);
    expect(deploy.jobs["runtime-diagnostics"]!.if).toBe("github.event_name == 'workflow_dispatch' && inputs.runtime_diagnostics_only");
    expect(deploy.jobs.deploy!.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(deploy.jobs.deploy!.if).toContain("!inputs.runtime_diagnostics_only");
  });

  test("accepts deploy workflow runs only from the main deployment branch", async () => {
    const source = await readFile(
      new URL("../.github/workflows/production-monitor.yml", import.meta.url),
      "utf8",
    );
    const workflow = parse(source) as {
      on: {
        workflow_run: {
          branches: string[];
          types: string[];
          workflows: string[];
        };
      };
    };
    expect(workflow.on.workflow_run).toEqual({
      workflows: ["deploy"],
      types: ["completed"],
      branches: ["main"],
    });
  });

  test("gives every required iLert delivery a bounded end-to-end budget", async () => {
    const [workflowSource, actionSource] = await Promise.all([
      readFile(new URL("../.github/workflows/production-monitor.yml", import.meta.url), "utf8"),
      readFile(new URL("../.github/actions/ilert-event/action.yml", import.meta.url), "utf8"),
    ]);
    const workflow = parse(workflowSource) as {
      jobs: Record<string, {
        "timeout-minutes": number;
        steps: Array<{
          name?: string;
          uses?: string;
          "timeout-minutes"?: number;
          with?: Record<string, string | boolean>;
        }>;
      }>;
    };
    const retryMaxTime = /--retry-max-time\s+(\d+)/u.exec(actionSource);
    const requestMaxTime = /--max-time\s+(\d+)/u.exec(actionSource);
    const connectTimeout = /--connect-timeout\s+(\d+)/u.exec(actionSource);
    const retryDelay = /--retry-delay\s+(\d+)/u.exec(actionSource);
    const retryCount = /--retry\s+(\d+)/u.exec(actionSource);
    expect(retryMaxTime?.[1]).toBeDefined();
    expect(requestMaxTime?.[1]).toBeDefined();
    expect(connectTimeout?.[1]).toBeDefined();
    expect(retryDelay?.[1]).toBeDefined();
    expect(retryCount?.[1]).toBeDefined();
    const requestMaxSeconds = Number(requestMaxTime?.[1]);
    const retryMaxSeconds = Number(retryMaxTime?.[1]);
    const retryDelaySeconds = Number(retryDelay?.[1]);
    const retryAttempts = Number(retryCount?.[1]);
    expect(Number(connectTimeout?.[1])).toBeLessThanOrEqual(requestMaxSeconds);
    expect(retryMaxSeconds).toBeLessThanOrEqual(45);
    expect(retryMaxSeconds).toBeGreaterThan(retryDelaySeconds * retryAttempts);

    const requiredDeliveries = Object.entries(workflow.jobs).flatMap(([name, job]) =>
      job.steps
        .filter((step) =>
          step.uses === "./.github/actions/ilert-event" &&
          step.with?.["require-delivery"] === true
        )
        .map((delivery) => ({ delivery, job, name }))
    );
    expect(requiredDeliveries.map(({ name }) => name).sort()).toEqual([
      "notify",
      "resolve",
      "resolve-release-recovery",
      "resolve-test-alert",
    ]);

    // retry-max-time includes failed requests and retry delays, but curl may
    // start one final max-time request immediately before that timer expires.
    const curlWorstCaseSeconds = retryMaxSeconds + requestMaxSeconds;
    const shellOverheadSeconds = 15;
    const minimumDeliveryHeadroomSeconds = 30;
    for (const { delivery, job } of requiredDeliveries) {
      expect(delivery?.with?.["require-delivery"]).toBe(true);
      expect(delivery["timeout-minutes"]! * 60 - curlWorstCaseSeconds - shellOverheadSeconds)
        .toBeGreaterThanOrEqual(minimumDeliveryHeadroomSeconds);
      expect(job.steps.every((step) => (step["timeout-minutes"] ?? 0) > 0)).toBe(true);
      const totalStepBudgetMinutes = job.steps.reduce(
        (total, step) => total + step["timeout-minutes"]!,
        0,
      );
      expect(job["timeout-minutes"] - totalStepBudgetMinutes).toBeGreaterThanOrEqual(1);
    }
  });

  test("schedules a bounded management-only sweep for interrupted canary cleanup", async () => {
    const source = await readFile(
      new URL("../.github/workflows/production-monitor.yml", import.meta.url),
      "utf8",
    );
    const workflow = parse(source) as {
      jobs: {
        "canary-orphan-sweep": {
          if: string;
          "timeout-minutes": number;
          steps: Array<{
            env?: Record<string, string>;
            name?: string;
            "timeout-minutes"?: number;
            uses?: string;
            with?: Record<string, string>;
            run?: string;
          }>;
        };
      };
    };
    const sweep = workflow.jobs["canary-orphan-sweep"];
    expect(sweep.if).toBe(
      "${{ needs.deployment-trust.outputs.trusted == 'true' && vars.POSTIL_ILERT_CANARY_SWEEP_ENABLED == 'true' && (github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.reconcile_alert_stream != true && inputs.test_alert != true)) && (github.event_name != 'workflow_dispatch' || github.ref == 'refs/heads/main') }}",
    );
    expect(sweep["timeout-minutes"]).toBe(21);
    const managementLoad = sweep.steps.find(
      (step) => step.name === "Load iLert management secret from Infisical",
    );
    expect(managementLoad).toMatchObject({
      uses: "Infisical/secrets-action@6cd3f7c0e4cc0d2395ee4ef414eb6eeb5d3e73db",
      with: {
        "identity-id": "${{ secrets.INFISICAL_ILERT_MACHINE_IDENTITY_ID }}",
        "secret-name": "ILERT_API_KEY",
        "secret-path": "/",
      },
    });
    expect(sweep.steps.some((step) => step.with?.["secret-name"] === "ILERT_INTEGRATION_KEY"))
      .toBe(false);
    const recovery = sweep.steps.find(
      (step) => step.name === "Resolve and verify orphaned iLert canaries",
    );
    expect(recovery?.run).toBe(
      "timeout 14m bun run scripts/reconcile-ilert-alert-stream.ts --sweep-canary-orphans",
    );
    expect(recovery?.env).toEqual({
      POSTIL_ILERT_ALERT_SOURCE_ID: "${{ vars.POSTIL_ILERT_ALERT_SOURCE_ID }}",
    });
  });

  test("resolves a production failure after manual success and scheduled success", async () => {
    const source = await readFile(
      new URL("../.github/workflows/production-monitor.yml", import.meta.url),
      "utf8",
    );
    const workflow = parse(source) as {
      jobs: {
        resolve: {
          if: string;
          steps: Array<{
            "continue-on-error"?: boolean;
            if?: string;
            id?: string;
            name?: string;
            uses?: string;
            with?: Record<string, string>;
          }>;
        };
      };
    };
    const resolve = workflow.jobs.resolve;
    expect(resolve.if).toBe(
      "${{ needs.deployment-trust.outputs.trusted == 'true' && needs.smoke.result == 'success' && (github.event_name != 'workflow_dispatch' || github.ref == 'refs/heads/main') && (github.event_name != 'workflow_dispatch' || inputs.reconcile_alert_stream != true) && inputs.test_alert != true }}",
    );
    expect(resolve.steps.some((step) => step.name === "Check whether the previous run failed")).toBe(true);
    expect(resolve.steps.find((step) => step.name === "Resolve ilert alert")).toMatchObject({
      uses: "./.github/actions/ilert-event",
      if: "${{ steps.previous.outputs.conclusion == 'failure' }}",
      env: { ILERT_INTEGRATION_KEY: "${{ secrets.ILERT_INTEGRATION_KEY }}" },
      with: { "require-delivery": true },
    });
  });

  test("keeps release-recovery resolution delivery-required", async () => {
    const source = await readFile(
      new URL("../.github/workflows/production-monitor.yml", import.meta.url),
      "utf8",
    );
    const workflow = parse(source) as {
      jobs: {
        "resolve-release-recovery": {
          steps: Array<{
            name?: string;
            uses?: string;
            with?: Record<string, string | boolean>;
          }>;
        };
      };
    };
    expect(workflow.jobs["resolve-release-recovery"].steps.find(
      (step) => step.name === "Resolve ilert release recovery alert",
    )).toMatchObject({
      uses: "./.github/actions/ilert-event",
      with: { "require-delivery": true },
    });
  });

  test("keeps the iLert management credential outside application environment files", async () => {
    const [compose, environmentExample] = await Promise.all([
      readFile(new URL("../docker-compose.yml", import.meta.url), "utf8"),
      readFile(new URL("../.env.example", import.meta.url), "utf8"),
    ]);
    expect(environmentExample).not.toContain("ILERT_API_KEY=");
    expect(compose).not.toContain("ILERT_API_KEY");
  });

  test("routine iLert resolve safely no-ops when its optional key is absent", async () => {
    const source = await readFile(
      new URL("../.github/actions/ilert-event/action.yml", import.meta.url),
      "utf8",
    );
    const action = parse(source) as {
      runs: { steps: Array<{ name?: string; run?: string }> };
    };
    const run = action.runs.steps.find((step) => step.name === "Send event")?.run;
    expect(run).toBeDefined();
    const result = spawnSync("bash", ["-c", run!], {
      encoding: "utf8",
      env: {
        ALERT_KEY: "test-alert",
        DETAILS: "",
        EVENT_TYPE: "RESOLVE",
        NODE_ENV: "test",
        PATH: process.env.PATH,
        PRIORITY: "HIGH",
        REQUIRE_DELIVERY: "false",
        SUMMARY: "test resolve",
      } as NodeJS.ProcessEnv,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("nothing to resolve");
  });

  test("production monitor ALERT delivery fails when the iLert integration key is unavailable", async () => {
    const source = await readFile(
      new URL("../.github/actions/ilert-event/action.yml", import.meta.url),
      "utf8",
    );
    const action = parse(source) as {
      runs: { steps: Array<{ name?: string; run?: string }> };
    };
    const run = action.runs.steps.find((step) => step.name === "Send event")?.run;
    expect(run).toBeDefined();
    const result = spawnSync("bash", ["-c", run!], {
      encoding: "utf8",
      env: {
        ALERT_KEY: "test-alert",
        DETAILS: "",
        EVENT_TYPE: "ALERT",
        NODE_ENV: "test",
        PATH: process.env.PATH,
        PRIORITY: "HIGH",
        REQUIRE_DELIVERY: "true",
        SUMMARY: "test alert",
      } as NodeJS.ProcessEnv,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("ILERT_INTEGRATION_KEY is unset");
  });

  test("requires notification delivery and preserves optional events", async () => {
    const workflow = parse(
      await readFile(
        new URL("../.github/workflows/production-monitor.yml", import.meta.url),
        "utf8",
      ),
    ) as {
      jobs: {
        notify: {
          if: string;
          steps: Array<{
            name: string;
            with?: Record<string, unknown>;
          }>;
        };
        "resolve-release-recovery": {
          steps: Array<{ name: string; with?: Record<string, unknown> }>;
        };
        resolve: {
          steps: Array<{ name: string; with?: Record<string, unknown> }>;
        };
      };
    };
    const notification = workflow.jobs.notify.steps.find(
      (step) => step.name === "Send ilert event",
    );
    expect(workflow.jobs.notify.if).toBe(
      "${{ always() && needs.deployment-trust.outputs.trusted == 'true' && (needs.smoke.result == 'failure' || needs.release-recovery.result == 'failure' || needs.release-recovery.result == 'cancelled' || (inputs.test_alert == true && needs.smoke.result == 'success' && needs.release-recovery.result == 'success')) && (github.event_name != 'workflow_dispatch' || github.ref == 'refs/heads/main') }}",
    );
    expect(notification?.with?.["require-delivery"]).toBe(true);
    for (const [steps, name] of [
      [workflow.jobs["resolve-release-recovery"].steps, "Resolve ilert release recovery alert"],
      [workflow.jobs.resolve.steps, "Resolve ilert alert"],
    ] as const) {
      const resolveStep = steps.find((step) => step.name === name);
      expect(resolveStep).toBeDefined();
      expect(resolveStep?.with?.["require-delivery"]).toBe(true);
    }

    const action = parse(
      await readFile(
        new URL("../.github/actions/ilert-event/action.yml", import.meta.url),
        "utf8",
      ),
    ) as { runs: { steps: Array<{ run: string }> } };
    const workingDirectory = mkdtempSync(join(tmpdir(), "postil-ilert-action-"));
    const curlMarker = join(workingDirectory, "curl-invoked");
    const summary = join(workingDirectory, "summary");
    const curl = join(workingDirectory, "curl");
    writeFileSync(curl, `#!/bin/sh\ntouch "${curlMarker}"\nexit 1\n`);
    chmodSync(curl, 0o700);
    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${workingDirectory}:${process.env.PATH ?? ""}`,
      GITHUB_STEP_SUMMARY: summary,
      RUNNER_TEMP: workingDirectory,
      EVENT_TYPE: "ALERT",
      SUMMARY: "Postil production monitor failed",
      ALERT_KEY: "postil-production-monitor",
      DETAILS: "Production checks failed",
      PRIORITY: "HIGH",
      REQUIRE_DELIVERY: "true",
    };
    delete environment.ILERT_INTEGRATION_KEY;

    try {
      const run = (eventType: string, requireDelivery: string) =>
        spawnSync("bash", ["-c", action.runs.steps[0]!.run], {
          cwd: workingDirectory,
          env: {
            ...environment,
            EVENT_TYPE: eventType,
            REQUIRE_DELIVERY: requireDelivery,
          },
          encoding: "utf8",
        });

      const requiredAlert = run("ALERT", "true");
      expect(requiredAlert.status).toBe(1);
      expect(requiredAlert.stdout).toContain("::error title=External alerting is not configured");
      const failureSummary = await readFile(summary, "utf8");
      expect(failureSummary).toContain("### External alert delivery failed");
      expect(failureSummary).toContain("ilert received nothing.\n\n- **Event:** ALERT");
      expect(failureSummary).toContain("**Event:** ALERT");
      expect(failureSummary).toContain("**Summary:** Postil production monitor failed");
      expect(failureSummary).toContain("**Alert key:** `postil-production-monitor`");
      expect(failureSummary).toContain("**Alert key:** `postil-production-monitor`\n\nConfigure the alerting secret");
      expect(await Bun.file(curlMarker).exists()).toBe(false);

      const legacyAlert = run("ALERT", "false");
      expect(legacyAlert.status).toBe(0);
      expect(legacyAlert.stdout).toContain("::warning title=External alerting is not configured");
      expect(await Bun.file(curlMarker).exists()).toBe(false);

      const resolve = run("RESOLVE", "false");
      expect(resolve.status).toBe(0);
      expect(resolve.stdout).toContain("nothing to resolve");
      expect(await Bun.file(curlMarker).exists()).toBe(false);
    } finally {
      rmSync(workingDirectory, { recursive: true, force: true });
    }
  });

  test("enforces monitor health, collection, delivery, failure, and stuck-pass signals", async () => {
    const source = await readFile(
      new URL("../.github/workflows/production-monitor.yml", import.meta.url),
      "utf8",
    );

    expect(
      source.match(/https:\/\/postil\.dev\/api\/health\/monitor/g),
    ).toHaveLength(1);
    expect(source).toContain(
      "--dump-header .cache/monitor-health-headers.out",
    );
    expect(source).toContain(
      "grep -iq '^x-robots-tag: noindex, nofollow' .cache/monitor-health-headers.out",
    );
    expect(source).toContain("monitor_health_failed=0");
    expect(source).toContain('stale_found="${monitor_health_failed}"');
    expect(source).toContain("postil_private_monitor_collection_fresh 1");
    expect(source).toContain("postil_monitor_heartbeat_delivery_fresh 1");
    expect(source).toContain(
      'postil_private_monitor_consecutive_failed_passes" { print $2 }',
    );
    expect(source).toContain(
      '$(printf \'%.0f\' "${monitor_failures:-0}") > 1',
    );
    expect(source).toContain(
      'postil_private_monitor_running_pass_age_seconds" { print $2 }',
    );
    expect(source).toContain(
      '$(printf \'%.0f\' "${monitor_running_age:-0}") > 900',
    );
  });

  test("allows one failed pass and 900 seconds, then fails at the next boundary", async () => {
    const source = await readFile(
      new URL("../.github/workflows/production-monitor.yml", import.meta.url),
      "utf8",
    );
    const policyStart = source.indexOf("            monitor_failures=$(awk");
    const policyEnd = source.indexOf(
      "            review_age=$(grep",
      policyStart,
    );
    expect(policyStart).toBeGreaterThan(-1);
    expect(policyEnd).toBeGreaterThan(policyStart);
    const policy = source
      .slice(policyStart, policyEnd)
      .replace(/^ {12}/gm, "");

    const evaluate = (
      failures: number | null,
      runningAge: number | null,
    ) => {
      const metrics = [
        failures === null
          ? null
          : `postil_private_monitor_consecutive_failed_passes ${failures}`,
        runningAge === null
          ? null
          : `postil_private_monitor_running_pass_age_seconds ${runningAge}`,
      ]
        .filter((line): line is string => line !== null)
        .join("\n");
      const workingDirectory = mkdtempSync(
        join(tmpdir(), "postil-monitor-policy-"),
      );
      const script = `set -euo pipefail
mkdir -p .cache
cat > .cache/metrics.out <<'METRICS'
${metrics}
METRICS
stale_found=0
${policy}
exit "${"${stale_found}"}"
`;
      try {
        return spawnSync("bash", ["-c", script], {
          cwd: workingDirectory,
          encoding: "utf8",
        }).status;
      } finally {
        rmSync(workingDirectory, { recursive: true, force: true });
      }
    };

    expect(evaluate(1, 900)).toBe(0);
    expect(evaluate(2, 900)).toBe(1);
    expect(evaluate(1, 901)).toBe(1);
    expect(evaluate(null, 900)).toBe(1);
    expect(evaluate(1, null)).toBe(1);
  });

  test("workflow skips only explicitly disabled external delivery and preserves internal freshness checks", async () => {
    const source = await readFile(new URL("../.github/workflows/production-monitor.yml", import.meta.url), "utf8");
    const workflow = parse(source) as { jobs: { smoke: { steps: Array<{ name: string; run?: string }> } } };
    const run = workflow.jobs.smoke.steps.find((step) => step.name === "Check public endpoints")!.run!;
    const start = run.indexOf('stale_found="${monitor_health_failed}"');
    const end = run.indexOf("# A running review", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const workingDirectory = mkdtempSync(join(tmpdir(), "postil-heartbeat-switch-"));
    mkdirSync(join(workingDirectory, ".cache"));
    try {
      for (const [enabled, delivered, processFresh, collectionFresh, expected] of [
        ["0", "0", "1", "1", "0"],
        ["0", "0", "0", "1", "1"],
        ["0", "0", "1", "0", "1"],
        ["1", "0", "1", "1", "1"],
        ["1", "1", "1", "1", "0"],
        [undefined, "0", "1", "1", "1"],
      ]) {
        writeFileSync(join(workingDirectory, ".cache/metrics.out"), [
          `postil_private_monitor_heartbeat_fresh ${processFresh}`,
          `postil_private_monitor_collection_fresh ${collectionFresh}`,
          `postil_monitor_heartbeat_delivery_fresh ${delivered}`,
          ...(enabled === undefined ? [] : [`postil_monitor_heartbeat_delivery_enabled ${enabled}`]),
        ].join("\n") + "\n");
        const result = spawnSync("bash", ["-ec", `monitor_health_failed=0\n${run.slice(start, end)}\nprintf 'result=%s' "$stale_found"`], {
          cwd: workingDirectory, encoding: "utf8",
        });
        expect(result.status).toBe(0);
        expect(result.stdout).toContain(`result=${expected}`);
        if (enabled === "0") expect(result.stdout).toContain("explicitly disabled");
      }
    } finally {
      rmSync(workingDirectory, { recursive: true, force: true });
    }
  });

  test("collects metrics before failing an unhealthy monitor probe", async () => {
    const source = await readFile(
      new URL("../.github/workflows/production-monitor.yml", import.meta.url),
      "utf8",
    );
    const workflow = parse(source) as {
      jobs: { smoke: { steps: Array<{ name: string; run?: string }> } };
    };
    const run = workflow.jobs.smoke.steps.find(
      (step) => step.name === "Check public endpoints",
    )?.run;
    expect(run).toBeDefined();

    const workingDirectory = mkdtempSync(
      join(tmpdir(), "postil-monitor-workflow-"),
    );
    const metrics = [
      "postil_database_up 1",
      "postil_private_monitor_heartbeat_fresh 1",
      "postil_private_monitor_collection_fresh 1",
      "postil_monitor_heartbeat_delivery_fresh 1",
      "postil_private_monitor_consecutive_failed_passes 0",
      "postil_private_monitor_running_pass_age_seconds 0",
      "postil_oldest_running_review_age_seconds 0",
      "postil_check_run_cleanup_failures_30m 0",
      "postil_operator_alert_failures_current 0",
      "postil_oldest_operator_alert_pending_age_seconds 0",
      "postil_billing_settlement_failures_current 0",
      "postil_oldest_billing_settlement_pending_age_seconds 0",
      "postil_unmatched_billing_provider_events_24h 0",
      "postil_oldest_billing_checkout_open_age_seconds 0",
      "postil_billing_checkout_failures_24h 0",
      ...[
        "operational_failure",
        "scorer_failure",
        "scorer_fallback",
        "model_fallback",
        "invalid_output",
        "failed_job",
      ].map(
        (category) =>
          `postil_review_incidents_30m{category="${category}"} 0`,
      ),
      'postil_oldest_job_age_seconds{status="queued"} 0',
      'postil_oldest_job_age_seconds{status="running"} 0',
    ].join("\n");
    const fakeCurl = `curl() {
  local output_path=/dev/null
  local header_path=""
  local url="${"${!#}"}"
  while (( "$#" )); do
    case "$1" in
      --output) output_path="$2"; shift 2 ;;
      --dump-header) header_path="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  if [[ -n "$header_path" ]]; then
    printf 'HTTP/2 200\\nx-robots-tag: noindex, nofollow\\n' > "$header_path"
  fi
  case "$url" in
    https://postil.dev/api/health/monitor)
      printf '{"ok":false,"monitor":{"process":"up","collection":"stale","heartbeatDelivery":"up"}}\\n' > "$output_path"
      printf '503'
      return 22
      ;;
    https://postil.dev/robots.txt)
      printf 'User-Agent: *\\nAllow: /\\nSitemap: https://postil.dev/sitemap.xml\\n' > "$output_path"
      ;;
    https://postil.dev/about)
      printf '308 https://postil.dev/why-postil'
      ;;
    'https://www.postil.dev/docs?utm_source=monitor')
      printf '308 https://postil.dev/docs?utm_source=monitor'
      ;;
    https://postil.dev/api/health/dependencies)
      printf '{"ok":true}\\n' > "$output_path"
      printf '200'
      ;;
    https://postil.dev/api/metrics)
      printf '%s\\n' '${metrics}' > "$output_path"
      touch metrics-collected
      printf '200'
      ;;
  esac
}
`;

    try {
      const result = spawnSync("bash", ["-c", `${fakeCurl}\n${run}`], {
        cwd: workingDirectory,
        encoding: "utf8",
        env: { ...process.env, METRICS_API_KEY: "test" },
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("Monitor health HTTP status: 503");
      expect(result.stdout).toContain('"collection":"stale"');
      expect(result.stdout).toContain("Full metrics for context:");
      expect(
        await Bun.file(join(workingDirectory, "metrics-collected")).exists(),
      ).toBe(true);
    } finally {
      rmSync(workingDirectory, { recursive: true, force: true });
    }
  });
});

function evaluateMonitorExpression(
  expression: string,
  context: { needs: unknown; inputs: unknown; github: unknown },
): unknown {
  const body = /^\$\{\{\s*(.*?)\s*\}\}$/u.exec(expression)?.[1];
  if (!body || !/^[a-z0-9_.\s'()&|=!/\-]+$/iu.test(body)) {
    throw new Error("Unsupported monitor expression");
  }
  const javascript = body
    .replaceAll("needs.deployment-trust", "needs.deploymentTrust")
    .replaceAll("needs.release-recovery", "needs.releaseRecovery");
  const evaluate = new Function(
    "needs", "inputs", "github", "always", `return (${javascript});`,
  ) as (needs: unknown, inputs: unknown, github: unknown, always: () => boolean) => unknown;
  return evaluate(context.needs, context.inputs, context.github, () => true);
}

function resolveFinalizerAttempt(
  expression: string | undefined,
  producerAttempt: string,
  workflowAttempt: string,
): string {
  if (expression !== "${{ needs.alert-stream.outputs.producer-attempt || github.run_attempt }}") {
    throw new Error("finalizer attempt handoff is not recoverable");
  }
  return producerAttempt || workflowAttempt;
}

function boundedStepMinutes(step: { run?: string } | undefined): number {
  const match = /^timeout (\d+)m\b/u.exec(step?.run ?? "");
  if (!match) return 0;
  return Number(match[1]);
}
