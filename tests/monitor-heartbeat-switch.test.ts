import { afterEach, expect, test } from "bun:test";
import type { Pool } from "pg";

import {
  deliverExternalMonitorHeartbeat,
  runDatabaseMonitoringChecks,
} from "@/lib/private-monitoring";

const originalEnabled = process.env.POSTIL_MONITOR_HEARTBEAT_ENABLED;
afterEach(() => {
  if (originalEnabled === undefined) delete process.env.POSTIL_MONITOR_HEARTBEAT_ENABLED;
  else process.env.POSTIL_MONITOR_HEARTBEAT_ENABLED = originalEnabled;
});

test("disabling a configured heartbeat performs no fetch, receipt, or error-state write and can be reversed", async () => {
  let writes = 0;
  let requests = 0;
  const pool = { query: async () => { writes++; return { rows: [], rowCount: 1 }; } } as unknown as Pool;
  const options = {
    url: "https://beat.example.test/api/pings/example",
    instanceId: "monitor-test",
    fetchImpl: async () => { requests++; return new Response(null, { status: 204 }); },
  };
  process.env.POSTIL_MONITOR_HEARTBEAT_ENABLED = "0";
  expect(await deliverExternalMonitorHeartbeat(pool, options)).toBe("disabled");
  expect(requests).toBe(0);
  expect(writes).toBe(0);
  process.env.POSTIL_MONITOR_HEARTBEAT_ENABLED = "typo";
  await expect(deliverExternalMonitorHeartbeat(pool, options)).rejects.toThrow(/must be 0 or 1/);
  expect(requests).toBe(0);
  expect(writes).toBe(0);
  delete process.env.POSTIL_MONITOR_HEARTBEAT_ENABLED;
  expect(await deliverExternalMonitorHeartbeat(pool, options)).toBe("delivered");
  expect(requests).toBe(1);
  expect(writes).toBe(2);
});

test("private check explicitly reports disabled delivery and preserves all other checks", async () => {
  // SQL is unchanged: model missing receipt/worker and a genuine queue failure.
  const row = new Proxy({
    operational_failure_repositories: "[]",
    queued_job_age: "2000",
  } as Record<string, string | null>, {
    get: (target, key: string) => target[key] ?? null,
  });
  const pool = { query: async () => ({ rows: [row] }) } as unknown as Pool;
  process.env.POSTIL_MONITOR_HEARTBEAT_ENABLED = "1";
  const enabled = await runDatabaseMonitoringChecks(pool, { externalHeartbeatConfigured: true });
  expect(enabled.find((check) => check.key === "monitor-heartbeat-delivery")).toMatchObject({ healthy: false });
  process.env.POSTIL_MONITOR_HEARTBEAT_ENABLED = "0";
  const disabled = await runDatabaseMonitoringChecks(pool, { externalHeartbeatConfigured: true });
  expect(disabled.find((check) => check.key === "monitor-heartbeat-delivery")).toMatchObject({
    healthy: true,
    summary: "External dead-man heartbeat is disabled",
    detail: expect.stringContaining("POSTIL_MONITOR_HEARTBEAT_ENABLED=0"),
  });
  const otherChecks = (checks: typeof enabled) => checks.filter((check) => check.key !== "monitor-heartbeat-delivery");
  expect(otherChecks(disabled)).toEqual(otherChecks(enabled));
  expect(disabled.find((check) => check.key === "worker-heartbeat")).toMatchObject({ healthy: false });
  expect(disabled.find((check) => check.key === "queued-job-age")).toMatchObject({ healthy: false });
});
