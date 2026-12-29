import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

const originalHeartbeatEnabled = process.env.POSTIL_MONITOR_HEARTBEAT_ENABLED;

const TOKEN = "metrics-route-test-token";

let queryShouldThrow = false;
let collectionShouldThrow = false;
let collectionShouldStall = false;
let privateMonitorHeartbeatAge = "42";
let privateMonitorCollectionAge = "35";
let privateMonitorHeartbeatDeliveryAge = "30";
let getPoolCalls = 0;
let queryCalls = 0;
let lastMetricsSql = "";
let webhookEvents: Array<{ event: string; count: string }> = [];
let simulateProductionPool = false;
let simulatedQueryDurationMs = 0;
let simulatedActiveQueries = 0;
let simulatedPoolWaits = 0;
const simulatedWaiters: Array<{
  resolve: () => void;
  timer: ReturnType<typeof setTimeout>;
}> = [];

async function withProductionPoolSlot<T>(operation: () => Promise<T>): Promise<T> {
  if (!simulateProductionPool) return operation();
  if (simulatedActiveQueries >= 2) {
    simulatedPoolWaits += 1;
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(waiter.timer);
          resolve();
        },
        timer: undefined as unknown as ReturnType<typeof setTimeout>,
      };
      waiter.timer = setTimeout(() => {
        const index = simulatedWaiters.indexOf(waiter);
        if (index >= 0) simulatedWaiters.splice(index, 1);
        reject(new Error("timeout exceeded when trying to connect"));
      }, 2_000);
      simulatedWaiters.push(waiter);
    });
  } else {
    simulatedActiveQueries += 1;
  }
  try {
    if (simulatedQueryDurationMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, simulatedQueryDurationMs));
    }
    return await operation();
  } finally {
    const next = simulatedWaiters.shift();
    if (next) next.resolve();
    else simulatedActiveQueries -= 1;
  }
}

mock.module("@/lib/db", () => ({
  getPool: () => {
    getPoolCalls += 1;
    return {
      query: async (query: string | { text: string; query_timeout?: number }) => {
        const text = typeof query === "string" ? query : query.text;
        queryCalls += 1;
        return withProductionPoolSlot(async () => {
          if (queryShouldThrow) throw new Error("database unavailable");
          if (text.trim() === "SELECT 1") return { rows: [{ "?column?": 1 }] };
          if (text.includes("pg_database_size(current_database())")) {
            if (collectionShouldThrow) throw new Error("ancillary metrics query failed");
            if (collectionShouldStall) return new Promise(() => {});
          }
          if (text.includes("pg_database_size(current_database())")) lastMetricsSql = text;
          return queryResponse(text);
        });
      },
    };
  },
}));

const { GET } = await import("@/app/api/metrics/route");

beforeEach(() => {
  process.env.METRICS_TOKEN = TOKEN;
  delete process.env.POSTIL_MONITOR_HEARTBEAT_ENABLED;
  queryShouldThrow = false;
  collectionShouldThrow = false;
  collectionShouldStall = false;
  privateMonitorHeartbeatAge = "42";
  privateMonitorCollectionAge = "35";
  privateMonitorHeartbeatDeliveryAge = "30";
  getPoolCalls = 0;
  queryCalls = 0;
  lastMetricsSql = "";
  webhookEvents = [
    { event: "issues", count: "2" },
    { event: "pull_request", count: "7" },
  ];
  simulateProductionPool = false;
  simulatedQueryDurationMs = 0;
  simulatedActiveQueries = 0;
  simulatedPoolWaits = 0;
  simulatedWaiters.length = 0;
});

afterEach(() => {
  if (originalHeartbeatEnabled === undefined) delete process.env.POSTIL_MONITOR_HEARTBEAT_ENABLED;
  else process.env.POSTIL_MONITOR_HEARTBEAT_ENABLED = originalHeartbeatEnabled;
  delete process.env.METRICS_TOKEN;
  delete process.env.METRICS_API_KEY;
});

function queryResponse(text: string): {
  rows: Array<Record<string, string | null>>;
} {
  const sql = text.replace(/\s+/g, " ");
  if (sql.includes("pg_database_size(current_database())")) {
    expect(sql).toContain("kind = 'check-run-cleanup'");
    expect(sql).toContain("status = 'failed'");
    expect(sql).toContain("run_after >= now() - interval '30 minutes'");
    expect(sql).toContain("FROM ilert_alert_events ORDER BY sequence DESC LIMIT 1");
    expect(sql).not.toContain("count(*)::text FROM ilert_alert_events");
    return {
      rows: [
        {
          database_size_bytes: "123456",
          active_sessions: "2",
          private_monitor_heartbeat_age_seconds: privateMonitorHeartbeatAge,
          private_monitor_collection_age_seconds: privateMonitorCollectionAge,
          private_monitor_heartbeat_delivery_age_seconds:
            privateMonitorHeartbeatDeliveryAge,
          private_monitor_consecutive_failed_passes: "2",
          private_monitor_running_pass_age_seconds: "75",
          ilert_alert_last_received_age_seconds: "120",
          queue_depth: "7",
          users_total: "42",
          active_installations: "3",
          suspended_installations: "1",
          enabled_repositories: "12",
          disabled_repositories: "4",
          reviews_queued_24h: "6",
          reviews_started_24h: "3",
          reviews_finished_24h: "2",
          webhook_pending: "2",
          oldest_webhook_pending_age_seconds: "75",
          webhook_recovery_requests: "8",
          webhook_recovery_accepted: "5",
          webhook_recovery_recovered: "4",
          webhook_recovery_unresolved: "2",
          webhook_recovery_terminal: "1",
          webhook_recovery_last_scan_age_seconds: "42",
          operator_alert_failures_current: "1",
          oldest_operator_alert_pending_age_seconds: "90",
          billing_settlement_failures_current: "2",
          billing_settlements_reconciling_current: "3",
          oldest_billing_settlement_pending_age_seconds: "120",
          unmatched_billing_provider_events_24h: "4",
          oldest_billing_checkout_open_age_seconds: "150",
          billing_checkout_failures_24h: "5",
          check_run_cleanup_failures_30m: "2",
          watchdog_kills: "5",
        },
      ],
    };
  }
  if (sql.includes("WHERE queued_at >= now() - interval '24 hours'")) {
    return { rows: [{ status: "completed", count: "6" }] };
  }
  if (sql.includes("FROM reviews GROUP BY status")) {
    return {
      rows: [
        { status: "queued", count: "5" },
        { status: "completed", count: "4" },
      ],
    };
  }
  if (sql.includes("count(*) FILTER (WHERE status = 'completed')")) {
    return { rows: [{ completed: "4", silent: "1" }] };
  }
  if (
    sql.includes("FROM webhook_deliveries") &&
    sql.includes("GROUP BY event")
  ) {
    return { rows: webhookEvents };
  }
  if (sql.includes("FROM jobs") && sql.includes("GROUP BY kind, status")) {
    return {
      rows: [
        { kind: "respond", status: "failed", count: "1" },
        { kind: "review", status: "queued", count: "7" },
        { kind: "review", status: "running", count: "2" },
      ],
    };
  }
  if (
    sql.includes("FROM operator_alert_deliveries") &&
    sql.includes("GROUP BY event, status")
  ) {
    return {
      rows: [
        { event: "trial_started", status: "delivered", count: "2" },
        { event: "trial_expired", status: "queued", count: "1" },
      ],
    };
  }
  if (
    sql.includes("FROM organizations o") &&
    sql.includes("LEFT JOIN organization_entitlements")
  ) {
    return {
      rows: [
        { status: "active", count: "9" },
        { status: "none", count: "2" },
      ],
    };
  }
  if (sql.includes("WHERE status IN ('queued', 'running')")) {
    return {
      rows: [
        { status: "queued", age_seconds: "300" },
        { status: "running", age_seconds: "45" },
      ],
    };
  }
  if (
    sql.includes("OR (status = 'queued' AND run_after <= now())") &&
    sql.includes("GROUP BY status")
  ) {
    expect(sql).toContain("ELSE run_after");
    expect(sql).not.toContain("ELSE created_at");
    return {
      rows: [
        { status: "queued", age_seconds: "300" },
        { status: "running", age_seconds: "45" },
      ],
    };
  }
  if (sql.includes("MIN(started_at)") && sql.includes("status = 'running'")) {
    return { rows: [{ age_seconds: "720" }] };
  }
  if (sql.includes("FROM usage_events")) {
    return {
      rows: [
        {
          model: 'qwen/"coder"',
          prompt_tokens: "1000",
          completion_tokens: "250",
        },
      ],
    };
  }
  if (
    sql.includes("AS operational_failure") &&
    sql.includes("AS scorer_fallback")
  ) {
    expect(sql).toContain("jsonb_array_elements");
    expect(sql).toContain("modelIncidents");
    expect(sql).not.toContain("JOIN review_logs");
    expect(sql).toContain(".postil/provider");
    expect(sql).toContain(".postil/model-output");
    expect(sql).toContain(
      "Hosted inference allowance is unavailable or fully reserved.",
    );
    expect(sql).toContain("Hosted review service is temporarily unavailable.");
    expect(sql).toContain("run_after >= now() - interval '30 minutes'");
    return {
      rows: [
        {
          operational_failure: "1",
          scorer_failure: "2",
          scorer_fallback: "3",
          model_fallback: "4",
          invalid_output: "5",
          failed_job: "6",
        },
      ],
    };
  }
  if (sql.includes("FROM private_monitor_check_failures")) {
    expect(sql).toContain("observed_at >= now() - interval '24 hours'");
    expect(sql).toContain("GROUP BY key, recovered");
    return {
      rows: [
        { key: "public-favicon", recovered: true, count: "3" },
        { key: "public-site", recovered: false, count: "1" },
      ] as unknown as Array<Record<string, string | null>>,
    };
  }
  throw new Error(`unexpected metrics query: ${text}`);
}

function metricsRequest(token = TOKEN): Request {
  return new Request("https://postil.dev/api/metrics", {
    headers: { authorization: `Bearer ${token}` },
  });
}

describe("/api/metrics", () => {
  test("keeps protected disabled behavior when no metrics token is configured", async () => {
    delete process.env.METRICS_TOKEN;

    const response = await GET(metricsRequest());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: "metrics disabled: METRICS_TOKEN is not configured",
    });
    expect(getPoolCalls).toBe(0);
    expect(queryCalls).toBe(0);
  });

  test("keeps bearer auth behavior before collecting database metrics", async () => {
    const response = await GET(metricsRequest("wrong-token"));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(getPoolCalls).toBe(0);
    expect(queryCalls).toBe(0);
  });

  test("accepts the legacy METRICS_API_KEY env name", async () => {
    delete process.env.METRICS_TOKEN;
    process.env.METRICS_API_KEY = TOKEN;

    const response = await GET(metricsRequest());
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).toContain(
      "# TYPE postil_database_up gauge\npostil_database_up 1\n",
    );
    expect(getPoolCalls).toBe(2);
  });

  test("emits activity and operations metrics when the DB is reachable", async () => {
    const response = await GET(metricsRequest());
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/plain; version=0.0.4; charset=utf-8",
    );
    expect(text).toContain(
      "# TYPE postil_database_up gauge\npostil_database_up 1\n",
    );
    expect(text).toContain("postil_database_metrics_collection_up 1\n");
    expect(text).toContain("postil_database_size_bytes 123456");
    expect(text).toContain("postil_sessions_active 2");
    expect(text).toContain("postil_private_monitor_heartbeat_age_seconds 42");
    expect(text).toContain("postil_private_monitor_heartbeat_fresh 1");
    expect(text).toContain("postil_private_monitor_collection_age_seconds 35");
    expect(text).toContain("postil_private_monitor_collection_fresh 1");
    expect(text).toContain("postil_monitor_heartbeat_delivery_age_seconds 30");
    expect(text).toContain("postil_monitor_heartbeat_delivery_enabled 1");
    expect(text).toContain("postil_monitor_heartbeat_delivery_fresh 1");
    expect(text).toContain("postil_private_monitor_consecutive_failed_passes 2");
    expect(text).toContain("postil_private_monitor_running_pass_age_seconds 75");
    expect(text).toContain("postil_ilert_alert_last_received_age_seconds 120");
    expect(text).toContain(
      '# TYPE postil_private_monitor_check_failures_24h gauge\npostil_private_monitor_check_failures_24h{key="public-favicon",recovered="true"} 3\npostil_private_monitor_check_failures_24h{key="public-site",recovered="false"} 1',
    );
    expect(text).toContain("postil_queue_depth 7");
    expect(text).toContain('postil_installations_current{state="active"} 3');
    expect(text).toContain('postil_installations_current{state="suspended"} 1');
    expect(text).toContain('postil_repositories_current{enabled="true"} 12');
    expect(text).toContain('postil_repositories_current{enabled="false"} 4');
    expect(text).toContain("postil_users_total 42");
    expect(text).toContain('postil_organizations_total{status="active"} 9');
    expect(text).toContain('postil_organizations_total{status="none"} 2');
    expect(text).toContain('postil_reviews_total{status="queued"} 5');
    expect(text).toContain('postil_reviews_total{status="running"} 0');
    expect(text).toContain('postil_reviews_24h{status="completed"} 6');
    expect(text).toContain('postil_review_activity_24h{event="queued"} 6');
    expect(text).toContain('postil_review_activity_24h{event="started"} 3');
    expect(text).toContain('postil_review_activity_24h{event="finished"} 2');
    expect(text).toContain("postil_silence_rate 0.2500");
    expect(text).toContain("postil_watchdog_kills_total 5");
    expect(text).toContain("postil_webhook_deliveries_24h 9");
    expect(text).toContain("postil_webhook_dispatch_pending 2");
    expect(text).toContain("postil_oldest_webhook_dispatch_age_seconds 75");
    expect(text).toContain("postil_github_webhook_recovery_requests_30d 8");
    expect(text).toContain("postil_github_webhook_recovery_accepted_30d 5");
    expect(text).toContain("postil_github_webhook_recovery_recovered_30d 4");
    expect(text).toContain("postil_github_webhook_recovery_unresolved 2");
    expect(text).toContain("postil_github_webhook_recovery_terminal 1");
    expect(text).toContain(
      "postil_github_webhook_recovery_last_scan_age_seconds 42",
    );
    expect(text).toContain(
      'postil_webhook_deliveries_24h_by_event{event="pull_request"} 7',
    );
    expect(text).toContain(
      'postil_jobs_current{kind="review",status="queued"} 7',
    );
    expect(text).toContain(
      'postil_jobs_current{kind="respond",status="failed"} 1',
    );
    expect(text).toContain(
      'postil_operator_alerts_current{event="trial_started",status="delivered"} 2',
    );
    expect(text).toContain("postil_operator_alert_failures_current 1");
    expect(text).toContain(
      "postil_oldest_operator_alert_pending_age_seconds 90",
    );
    expect(text).toContain("postil_billing_settlement_failures_current 2");
    expect(text).toContain("postil_billing_settlements_reconciling_current 3");
    expect(text).toContain(
      "postil_oldest_billing_settlement_pending_age_seconds 120",
    );
    expect(text).toContain("postil_unmatched_billing_provider_events_24h 4");
    expect(text).toContain(
      "postil_oldest_billing_checkout_open_age_seconds 150",
    );
    expect(text).toContain("postil_billing_checkout_failures_24h 5");
    expect(text).toContain("postil_check_run_cleanup_failures_30m 2");
    expect(text).toContain(
      'postil_oldest_job_age_seconds{status="queued"} 300',
    );
    expect(text).toContain(
      'postil_oldest_job_age_seconds{status="running"} 45',
    );
    expect(text).toContain("postil_oldest_running_review_age_seconds 720");
    expect(text).toContain(
      'postil_usage_tokens_total{model="qwen/\\"coder\\"",type="prompt"} 1000',
    );
    expect(text).toContain(
      'postil_usage_tokens_total{model="qwen/\\"coder\\"",type="completion"} 250',
    );
    expect(text).toContain(
      'postil_review_incidents_30m{category="operational_failure"} 1',
    );
    expect(text).toContain(
      'postil_review_incidents_30m{category="scorer_failure"} 2',
    );
    expect(text).toContain(
      'postil_review_incidents_30m{category="scorer_fallback"} 3',
    );
    expect(text).toContain(
      'postil_review_incidents_30m{category="model_fallback"} 4',
    );
    expect(text).toContain(
      'postil_review_incidents_30m{category="invalid_output"} 5',
    );
    expect(text).toContain(
      'postil_review_incidents_30m{category="failed_job"} 6',
    );
    expect(getPoolCalls).toBe(2);
    expect(queryCalls).toBe(14);
  });

  test("emits an explicit unhealthy sentinel when the private monitor heartbeat is absent", async () => {
    privateMonitorHeartbeatAge = "2147483647";
    privateMonitorCollectionAge = "2147483647";
    privateMonitorHeartbeatDeliveryAge = "2147483647";

    const response = await GET(metricsRequest());
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).toContain(
      "postil_private_monitor_heartbeat_age_seconds 2147483647",
    );
    expect(text).toContain("postil_private_monitor_heartbeat_fresh 0");
    expect(text).toContain(
      "postil_private_monitor_collection_age_seconds 2147483647",
    );
    expect(text).toContain("postil_private_monitor_collection_fresh 0");
    expect(text).toContain(
      "postil_monitor_heartbeat_delivery_age_seconds 2147483647",
    );
    expect(text).toContain("postil_monitor_heartbeat_delivery_fresh 0");
  });

  test("uses the event breakdown for the delivery total without recounting the day", async () => {
    webhookEvents = [{ event: "push", count: "11" }];
    const text = await (await GET(metricsRequest())).text();
    expect(text).toContain("postil_webhook_deliveries_24h 11\n");
    expect(text).toContain('postil_webhook_deliveries_24h_by_event{event="push"} 11');
    expect(lastMetricsSql).not.toContain("AS webhook_deliveries_24h");
  });

  test("reports zero deliveries for an empty event breakdown", async () => {
    webhookEvents = [];
    const text = await (await GET(metricsRequest())).text();
    expect(text).toContain("postil_webhook_deliveries_24h 0\n");
    expect(text).not.toContain("postil_webhook_deliveries_24h_by_event{");
  });

  test("excludes deliveries whose dispatch jobs all terminally failed from pending age", async () => {
    await GET(metricsRequest());
    expect(lastMetricsSql).toContain("job.status = 'failed'");
    expect(lastMetricsSql).toContain("job.status IN ('queued', 'running')");
    expect(lastMetricsSql).toContain("job.payload->>'deliveryId' = delivery.delivery_id");
  });

  test("collects metrics when queries contend for the two-connection production pool", async () => {
    simulateProductionPool = true;
    simulatedQueryDurationMs = 350;

    const response = await GET(metricsRequest());
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).toContain("postil_database_up 1\n");
    expect(text).toContain("postil_database_metrics_collection_up 1\n");
    expect(text).toContain("postil_database_size_bytes 123456");
    expect(text).toContain("postil_queue_depth 7");
    // The reachability probe shares the collector's slots, so no query ever
    // waits in the pool's checkout queue.
    expect(simulatedPoolWaits).toBe(0);
  }, 15_000);

  test("distinguishes ancillary query failure from database reachability", async () => {
    collectionShouldThrow = true;

    const response = await GET(metricsRequest());
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).toContain("postil_database_up 1\n");
    expect(text).toContain("postil_database_metrics_collection_up 0\n");
    expect(text).not.toContain("postil_queue_depth");
  });

  test("reports collection timeout without claiming database downtime", async () => {
    collectionShouldStall = true;

    const response = await GET(metricsRequest());
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).toContain("postil_database_up 1\n");
    expect(text).toContain("postil_database_metrics_collection_up 0\n");
    expect(text).not.toContain("postil_queue_depth");
  }, 15_000);

  test("keeps the scrape successful and reports database down when DB access fails", async () => {
    queryShouldThrow = true;

    const response = await GET(metricsRequest());
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).toContain(
      "# TYPE postil_database_up gauge\npostil_database_up 0\n",
    );
    expect(text).not.toContain("postil_database_size_bytes");
    expect(text).not.toContain("postil_queue_depth");
    expect(text).toContain("postil_database_metrics_collection_up 0\n");
    expect(getPoolCalls).toBe(2);
    expect(queryCalls).toBeGreaterThanOrEqual(2);
    expect(queryCalls).toBeLessThanOrEqual(3);
  });

  test("reports collection down when database failure occurs under the production pool", async () => {
    simulateProductionPool = true;
    simulatedQueryDurationMs = 350;
    queryShouldThrow = true;

    const response = await GET(metricsRequest());
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).toContain(
      "# TYPE postil_database_up gauge\npostil_database_up 0\n",
    );
    expect(text).toContain("postil_database_metrics_collection_up 0\n");
    expect(text).not.toContain("postil_database_size_bytes");
  });
});


test("disabled external delivery is explicit and never exported as fresh", async () => {
  process.env.POSTIL_MONITOR_HEARTBEAT_ENABLED = "0";
  const response = await GET(new Request("https://postil.example.test/api/metrics", {
    headers: { authorization: `Bearer ${TOKEN}` },
  }));
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).toContain("postil_monitor_heartbeat_delivery_enabled 0");
  expect(text).toContain("postil_monitor_heartbeat_delivery_fresh 0");
  expect(text).toContain("postil_monitor_heartbeat_delivery_age_seconds 30");
  expect(text).toContain("postil_private_monitor_heartbeat_fresh 1");
  expect(text).toContain("postil_private_monitor_collection_fresh 1");
});
