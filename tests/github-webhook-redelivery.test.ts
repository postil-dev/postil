import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import type { Pool } from "pg";
import { runDatabaseMonitoringChecks } from "@/lib/private-monitoring";

import { createEphemeralDatabase, type EphemeralDatabase } from "./ephemeral-database";
import { runWebhookRedeliveryPass } from "@/lib/github/webhook-redelivery";

const TEST_URL = process.env.POSTIL_TEST_DATABASE_URL;
const describeDb = TEST_URL ? describe : describe.skip;
const NOW = new Date("2026-07-17T12:00:00.000Z");
const FAILED_AT = "2026-07-17T11:50:00.000Z";

interface DeliveryFixture {
  id: number;
  guid: string;
  delivered_at: string;
  redelivery: boolean;
  status: string;
  status_code: number | null;
  event: string;
}

function failedDelivery(overrides: Partial<DeliveryFixture> = {}): DeliveryFixture {
  return {
    id: 101,
    guid: "failure-guid",
    delivered_at: FAILED_AT,
    redelivery: false,
    status: "timed out",
    status_code: null,
    event: "pull_request",
    ...overrides,
  };
}

function page(
  deliveries: DeliveryFixture[],
  headers: Record<string, string> = {},
): Response {
  return Response.json(deliveries, {
    headers: {
      "x-ratelimit-remaining": "5000",
      "x-ratelimit-reset": String(Math.floor(NOW.getTime() / 1_000) + 3_600),
      ...headers,
    },
  });
}

function fetchQueue(
  responses: Array<Response | Error>,
  calls: Array<{ url: string; method: string }>,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
    });
    const next = responses.shift();
    if (next === undefined) throw new Error("unexpected fetch");
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
}

describeDb("GitHub App webhook redelivery", () => {
  let db: EphemeralDatabase;
  let pool: Pool;

  beforeAll(async () => {
    db = await createEphemeralDatabase("webhook_redelivery");
    pool = db.pool;
  }, 30_000);

  beforeEach(async () => {
    await pool.query(
      "TRUNCATE github_webhook_delivery_recoveries, github_webhook_redelivery_state",
    );
  });

  afterAll(async () => {
    await db?.drop();
  }, 30_000);

  test("redelivers a server-down delivery once and records its successful outcome", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const first = await runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-a",
      appJwt: "test-jwt",
      fetchImpl: fetchQueue([page([failedDelivery()]), new Response(null, { status: 202 })], calls),
    });

    expect(first.accepted).toBe(1);
    expect(calls.map((call) => call.method)).toEqual(["GET", "POST"]);

    const secondCalls: Array<{ url: string; method: string }> = [];
    const second = await runWebhookRedeliveryPass(pool, {
      now: new Date(NOW.getTime() + 60_000),
      owner: "worker-b",
      appJwt: "test-jwt",
      fetchImpl: fetchQueue([page([failedDelivery()])], secondCalls),
    });
    expect(second.requested).toBe(0);
    expect(secondCalls.map((call) => call.method)).toEqual(["GET"]);

    const receipt = await pool.query<{
      request_attempts: number;
      request_state: string;
      request_status_code: number;
    }>(
      `SELECT request_attempts, request_state, request_status_code
         FROM github_webhook_delivery_recoveries
        WHERE delivery_id = '101'`,
    );
    expect(receipt.rows[0]).toEqual({
      request_attempts: 1,
      request_state: "accepted",
      request_status_code: 202,
    });
  });

  test("preserves int64 delivery IDs that exceed JavaScript's safe integer range", async () => {
    const deliveryId = "9007199254740993";
    const fixture = JSON.stringify({ ...failedDelivery(), id: "delivery-id" });
    const response = new Response(
      `[${fixture.replace('"delivery-id"', deliveryId)}]`,
      {
        headers: {
          "content-type": "application/json",
          "x-ratelimit-remaining": "5000",
          "x-ratelimit-reset": String(Math.floor(NOW.getTime() / 1_000) + 3_600),
        },
      },
    );

    const result = await runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-a",
      appJwt: "test-jwt",
      maxRedeliveries: 0,
      fetchImpl: fetchQueue([response], []),
    });

    expect(result.pages).toBe(1);
    expect(result.observed).toBe(1);
    const receipt = await pool.query<{ delivery_id: string }>(
      "SELECT delivery_id FROM github_webhook_delivery_recoveries",
    );
    expect(receipt.rows[0]?.delivery_id).toBe(deliveryId);
    const state = await pool.query<{
      last_page_at: Date | null;
      last_sweep_completed_at: Date | null;
      last_error_category: string | null;
    }>(
      `SELECT last_page_at, last_sweep_completed_at, last_error_category
         FROM github_webhook_redelivery_state
        WHERE id = 1`,
    );
    expect(state.rows[0]).toEqual({
      last_page_at: NOW,
      last_sweep_completed_at: NOW,
      last_error_category: null,
    });
  });

  test("continues past incidental delivery metadata changes", async () => {
    const delivery = {
      id: 103,
      guid: "pending-guid",
      delivered_at: FAILED_AT,
      redelivery: false,
      status: null,
      status_code: null,
      event: "x".repeat(180),
      action: null,
    };
    const result = await runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-a",
      appJwt: "test-jwt",
      maxRedeliveries: 0,
      fetchImpl: fetchQueue([Response.json([delivery])], []),
    });

    expect(result).toMatchObject({ pages: 1, observed: 1, requested: 0 });
    const receipt = await pool.query<{ event: string; outcome: string }>(
      "SELECT event, outcome FROM github_webhook_delivery_recoveries WHERE delivery_id = '103'",
    );
    expect(receipt.rows[0]).toEqual({ event: "x".repeat(120), outcome: "pending" });
  });

  test("links a later successful redelivery and does not retry the original failure", async () => {
    await pool.query(
      `INSERT INTO github_webhook_delivery_recoveries
         (delivery_id, delivery_guid, delivered_at, event, redelivery, outcome,
          request_state, request_attempts, request_status_code)
       VALUES ('101', 'failure-guid', $1, 'pull_request', false, 'failure',
               'accepted', 1, 202)`,
      [FAILED_AT],
    );
    const calls: Array<{ url: string; method: string }> = [];
    const successfulRedelivery = failedDelivery({
      id: 102,
      delivered_at: "2026-07-17T11:55:00.000Z",
      redelivery: true,
      status: "OK",
      status_code: 204,
    });
    const result = await runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-a",
      appJwt: "test-jwt",
      fetchImpl: fetchQueue([page([successfulRedelivery, failedDelivery()])], calls),
    });

    expect(result.recovered).toBe(1);
    expect(result.requested).toBe(0);
    expect(calls.map((call) => call.method)).toEqual(["GET"]);
    const receipt = await pool.query<{ request_state: string; recovery_delivery_id: string }>(
      `SELECT request_state, recovery_delivery_id
         FROM github_webhook_delivery_recoveries
        WHERE delivery_id = '101'`,
    );
    expect(receipt.rows[0]).toEqual({
      request_state: "recovered",
      recovery_delivery_id: "102",
    });
  });

  test("records a pending delivery without treating it as a failed attempt", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const result = await runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-a",
      appJwt: "test-jwt",
      fetchImpl: fetchQueue(
        [page([failedDelivery({ status: "Pending", status_code: null })])],
        calls,
      ),
    });
    expect(result.requested).toBe(0);
    expect(calls.map((call) => call.method)).toEqual(["GET"]);
    const row = await pool.query<{ outcome: string }>(
      "SELECT outcome FROM github_webhook_delivery_recoveries WHERE delivery_id = '101'",
    );
    expect(row.rows[0]?.outcome).toBe("pending");
  });

  test("retries one ambiguous timeout after the reconciliation delay and then stops", async () => {
    const firstCalls: Array<{ url: string; method: string }> = [];
    const first = await runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-a",
      appJwt: "test-jwt",
      fetchImpl: fetchQueue(
        [page([failedDelivery()]), new Error("simulated timeout")],
        firstCalls,
      ),
    });
    expect(first.retryable).toBe(1);

    const secondCalls: Array<{ url: string; method: string }> = [];
    const second = await runWebhookRedeliveryPass(pool, {
      now: new Date(NOW.getTime() + 11 * 60_000),
      owner: "worker-b",
      appJwt: "test-jwt",
      fetchImpl: fetchQueue([page([failedDelivery()]), new Response(null, { status: 202 })], secondCalls),
    });
    expect(second.accepted).toBe(1);

    const receipt = await pool.query<{ request_attempts: number; request_state: string }>(
      `SELECT request_attempts, request_state
         FROM github_webhook_delivery_recoveries
        WHERE delivery_id = '101'`,
    );
    expect(receipt.rows[0]).toEqual({ request_attempts: 2, request_state: "accepted" });
  });

  test("caps ambiguous attempts across delivery ids that share a GUID", async () => {
    await pool.query(
      `INSERT INTO github_webhook_delivery_recoveries
         (delivery_id, delivery_guid, delivered_at, event, redelivery, outcome,
          request_state, request_attempts, last_requested_at)
       VALUES
         ('101', 'failure-guid', '2026-07-17T11:40:00Z', 'pull_request', false,
          'failure', 'exhausted', 2, '2026-07-17T11:42:00Z'),
         ('102', 'failure-guid', '2026-07-17T11:45:00Z', 'pull_request', true,
          'failure', 'retryable', 1, '2026-07-17T11:47:00Z')`,
    );
    const calls: Array<{ url: string; method: string }> = [];
    const newestFailure = failedDelivery({
      id: 103,
      delivered_at: "2026-07-17T11:50:00.000Z",
      redelivery: true,
    });
    const result = await runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-a",
      appJwt: "test-jwt",
      fetchImpl: fetchQueue([page([newestFailure])], calls),
    });

    expect(result.requested).toBe(0);
    expect(calls.map((call) => call.method)).toEqual(["GET"]);
    const attempts = await pool.query<{ attempts: string }>(
      `SELECT sum(request_attempts)::text AS attempts
         FROM github_webhook_delivery_recoveries
        WHERE delivery_guid = 'failure-guid'`,
    );
    expect(attempts.rows[0]?.attempts).toBe("3");
  });

  test("exhausts a repeatedly rejected delivery after two bounded attempts", async () => {
    const firstCalls: Array<{ url: string; method: string }> = [];
    const first = await runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-a",
      appJwt: "test-jwt",
      fetchImpl: fetchQueue(
        [page([failedDelivery()]), new Response(null, { status: 503 })],
        firstCalls,
      ),
    });
    expect(first.retryable).toBe(1);

    const later = new Date(NOW.getTime() + 11 * 60_000);
    const secondCalls: Array<{ url: string; method: string }> = [];
    const second = await runWebhookRedeliveryPass(pool, {
      now: later,
      owner: "worker-b",
      appJwt: "test-jwt",
      fetchImpl: fetchQueue(
        [page([failedDelivery()]), new Response(null, { status: 503 })],
        secondCalls,
      ),
    });
    expect(second.exhausted).toBe(1);

    const thirdCalls: Array<{ url: string; method: string }> = [];
    const third = await runWebhookRedeliveryPass(pool, {
      now: new Date(later.getTime() + 11 * 60_000),
      owner: "worker-c",
      appJwt: "test-jwt",
      fetchImpl: fetchQueue([page([failedDelivery()])], thirdCalls),
    });
    expect(third.requested).toBe(0);
    expect(thirdCalls.map((call) => call.method)).toEqual(["GET"]);
  });

  test("a rescan does not make an old terminal redelivery failure recent again", async () => {
    const now = new Date();
    const failureTime = new Date(now.getTime() - 31 * 60_000);
    const delivery = failedDelivery({
      delivered_at: new Date(failureTime.getTime() - 120_000).toISOString(),
    });
    const first = await runWebhookRedeliveryPass(pool, {
      now: failureTime,
      appJwt: "test-jwt",
      fetchImpl: fetchQueue([page([delivery]), new Response(null, { status: 404 })], []),
    });
    expect(first.terminal).toBe(1);

    const terminalCheck = async () => (await runDatabaseMonitoringChecks(pool))
      .find((check) => check.key === "webhook-recovery-terminal");
    expect(await terminalCheck()).toMatchObject({ healthy: true });
    const rescan = await runWebhookRedeliveryPass(pool, {
      now,
      appJwt: "test-jwt",
      fetchImpl: fetchQueue([page([delivery])], []),
    });
    expect(rescan.requested).toBe(0);
    expect(await terminalCheck()).toMatchObject({ healthy: true });

    const fresh = failedDelivery({ ...delivery, id: 102, guid: "new-failure" });
    const next = await runWebhookRedeliveryPass(pool, {
      now: new Date(now.getTime() + 1_000),
      appJwt: "test-jwt",
      fetchImpl: fetchQueue([page([fresh]), new Response(null, { status: 404 })], []),
    });
    expect(next.terminal).toBe(1);
    expect(await terminalCheck()).toMatchObject({ healthy: false });
  });

  test("persists a bounded pagination cursor and resumes it on the next pass", async () => {
    const next = "https://api.github.com/app/hook/deliveries?per_page=100&cursor=next-page";
    const firstCalls: Array<{ url: string; method: string }> = [];
    const first = await runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-a",
      appJwt: "test-jwt",
      maxPages: 1,
      maxRedeliveries: 0,
      fetchImpl: fetchQueue([page([failedDelivery()], { link: `<${next}>; rel="next"` })], firstCalls),
    });
    expect(first.pages).toBe(1);

    const secondCalls: Array<{ url: string; method: string }> = [];
    await runWebhookRedeliveryPass(pool, {
      now: new Date(NOW.getTime() + 60_000),
      owner: "worker-b",
      appJwt: "test-jwt",
      maxPages: 1,
      maxRedeliveries: 0,
      fetchImpl: fetchQueue([page([])], secondCalls),
    });
    expect(secondCalls[0]?.url).toContain("cursor=next-page");
    const state = await pool.query<{ cursor: string | null }>(
      "SELECT cursor FROM github_webhook_redelivery_state WHERE id = 1",
    );
    expect(state.rows[0]?.cursor).toBeNull();
  });

  test("caps caller overrides below the scan lease budget", async () => {
    const deliveries = Array.from({ length: 12 }, (_, index) =>
      failedDelivery({ id: 1_000 + index, guid: `failure-guid-${index}` })
    );
    const requestCalls: Array<{ url: string; method: string }> = [];
    const requested = await runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-a",
      appJwt: "test-jwt",
      maxRedeliveries: 25,
      fetchImpl: fetchQueue(
        [page(deliveries), ...Array.from({ length: 10 }, () => new Response(null, { status: 202 }))],
        requestCalls,
      ),
    });
    expect(requested.requested).toBe(10);
    expect(requestCalls.filter((entry) => entry.method === "POST")).toHaveLength(10);

    await pool.query(
      "TRUNCATE github_webhook_delivery_recoveries, github_webhook_redelivery_state",
    );
    const pageCalls: Array<{ url: string; method: string }> = [];
    const link = (cursor: string) =>
      `<https://api.github.com/app/hook/deliveries?per_page=100&cursor=${cursor}>; rel="next"`;
    const paged = await runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-b",
      appJwt: "test-jwt",
      maxPages: 10,
      maxRedeliveries: 0,
      fetchImpl: fetchQueue(
        [
          page([failedDelivery({ id: 2_001 })], { link: link("page-2") }),
          page([failedDelivery({ id: 2_002 })], { link: link("page-3") }),
          page([failedDelivery({ id: 2_003 })], { link: link("page-4") }),
        ],
        pageCalls,
      ),
    });
    expect(paged.pages).toBe(3);
    expect(pageCalls).toHaveLength(3);
    const state = await pool.query<{ cursor: string | null }>(
      "SELECT cursor FROM github_webhook_redelivery_state WHERE id = 1",
    );
    expect(state.rows[0]?.cursor).toBe("page-4");
  });

  for (const count of [9, 10, 11]) {
    test(`continues a completed sweep's ${count} failures without waiting for the next sweep`, async () => {
      const failures = Array.from({ length: count }, (_, index) =>
        failedDelivery({ id: 1000 + index, guid: `backlog-${index}`, status_code: 503 })
      );
      const accepted = () => new Response(null, { status: 202 });
      const first = await runWebhookRedeliveryPass(pool, {
        now: NOW, appJwt: "test-jwt",
        fetchImpl: fetchQueue([page(failures), ...failures.slice(0, 10).map(accepted)], []),
      });
      expect(first.accepted).toBe(Math.min(count, 10));

      const calls: Array<{ url: string; method: string }> = [];
      const link = '<https://api.github.com/app/hook/deliveries?cursor=more>; rel="next"';
      const next = await runWebhookRedeliveryPass(pool, {
        now: new Date(NOW.getTime() + 900_000), maxPages: 1, appJwt: "test-jwt",
        fetchImpl: fetchQueue([page([failedDelivery()], { link }), accepted()], calls),
      });
      expect(next.accepted).toBe(Math.max(0, count - 10));
      expect(calls.filter(call => call.method === "POST").map(call => new URL(call.url).pathname))
        .toEqual(count === 11 ? ["/app/hook/deliveries/1010/attempts"] : []);
      const state = await pool.query("SELECT cursor, last_sweep_completed_at FROM github_webhook_redelivery_state");
      expect(state.rows[0]).toEqual({ cursor: "more", last_sweep_completed_at: NOW });
    });
  }

  test("partial scans respect the reserve, local receipts, retries and newer observations", async () => {
    const failures = Array.from({ length: 6 }, (_, index) =>
      failedDelivery({ id: 3000 + index, guid: `prior-${index}` })
    );
    await runWebhookRedeliveryPass(pool, {
      now: NOW, appJwt: "test-jwt", maxRedeliveries: 1,
      fetchImpl: fetchQueue([page(failures), new Error("ambiguous")], []),
    });
    await pool.query("INSERT INTO webhook_deliveries (delivery_id, event, completed_at) VALUES ('prior-1','pull_request',now())");
    const success = failedDelivery({ id: 4002, guid: "prior-2", redelivery: true,
      delivered_at: "2026-07-17T11:59:00Z", status: "OK", status_code: 204 });
    const link = '<https://api.github.com/app/hook/deliveries?cursor=more>; rel="next"';
    const calls: Array<{ url: string; method: string }> = [];
    const result = await runWebhookRedeliveryPass(pool, {
      now: new Date(NOW.getTime() + 900_000), maxPages: 1, appJwt: "test-jwt",
      fetchImpl: fetchQueue([
        page([success, failures[3]!], { link, "x-ratelimit-remaining": "26" }),
        new Response(null, { status: 202 }),
      ], calls),
    });
    expect(result.recovered).toBe(1);
    expect(result.accepted).toBe(1);
    expect(calls.map(call => call.method)).toEqual(["GET", "POST"]);
    expect(calls[1]?.url).toEndWith("/3004/attempts");
  });

  test("reconciles from the head before retrying an ambiguous request", async () => {
    await pool.query(
      `INSERT INTO github_webhook_redelivery_state (id, cursor, sweep_started_at)
       VALUES (1, 'deep-page', $1)`,
      [new Date(NOW.getTime() - 30 * 60_000)],
    );
    await pool.query(
      `INSERT INTO github_webhook_delivery_recoveries
         (delivery_id, delivery_guid, delivered_at, event, redelivery, outcome,
          request_state, request_attempts, next_attempt_at, last_requested_at)
       VALUES ('101', 'failure-guid', $1, 'pull_request', false, 'failure',
               'retryable', 1, $2, $3)`,
      [
        FAILED_AT,
        new Date(NOW.getTime() - 5 * 60_000),
        new Date(NOW.getTime() - 15 * 60_000),
      ],
    );

    const resumedCalls: Array<{ url: string; method: string }> = [];
    const resumed = await runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-a",
      appJwt: "test-jwt",
      fetchImpl: fetchQueue([page([])], resumedCalls),
    });
    expect(resumed.requested).toBe(0);
    expect(resumedCalls.map((entry) => entry.method)).toEqual(["GET"]);
    expect(resumedCalls[0]?.url).toContain("cursor=deep-page");

    const successfulRedelivery = failedDelivery({
      id: 102,
      delivered_at: "2026-07-17T11:55:00.000Z",
      redelivery: true,
      status: "OK",
      status_code: 204,
    });
    const headCalls: Array<{ url: string; method: string }> = [];
    const reconciled = await runWebhookRedeliveryPass(pool, {
      now: new Date(NOW.getTime() + 60_000),
      owner: "worker-b",
      appJwt: "test-jwt",
      fetchImpl: fetchQueue([page([successfulRedelivery, failedDelivery()])], headCalls),
    });
    expect(reconciled.recovered).toBe(1);
    expect(reconciled.requested).toBe(0);
    expect(headCalls.map((entry) => entry.method)).toEqual(["GET"]);
    expect(headCalls[0]?.url).not.toContain("cursor=");
  });

  test("rejects pagination outside the configured GitHub API origin", async () => {
    await pool.query(
      `INSERT INTO github_webhook_redelivery_state (id, cursor)
       VALUES (1, 'persisted-cursor')`,
    );
    let category: string | undefined;
    try {
      await runWebhookRedeliveryPass(pool, {
        now: NOW,
        owner: "worker-a",
        appJwt: "test-jwt",
        fetchImpl: fetchQueue(
          [
            page([failedDelivery()], {
              link: '<https://example.invalid/app/hook/deliveries?cursor=stolen>; rel="next"',
            }),
          ],
          [],
        ),
      });
    } catch (error) {
      category = (error as { category?: string }).category;
    }
    expect(category).toBe("invalid_pagination");
    const state = await pool.query<{ cursor: string | null }>(
      "SELECT cursor FROM github_webhook_redelivery_state WHERE id = 1",
    );
    expect(state.rows[0]?.cursor).toBeNull();
  });

  test("resets a persisted cursor rejected by GitHub", async () => {
    await pool.query(
      `INSERT INTO github_webhook_redelivery_state (id, cursor, sweep_started_at)
       VALUES (1, 'expired-cursor', $1)`,
      [new Date(NOW.getTime() - 60_000)],
    );
    let category: string | undefined;
    try {
      await runWebhookRedeliveryPass(pool, {
        now: NOW,
        owner: "worker-a",
        appJwt: "test-jwt",
        fetchImpl: fetchQueue([new Response(null, { status: 422 })], []),
      });
    } catch (error) {
      category = (error as { category?: string }).category;
    }
    expect(category).toBe("invalid_cursor");
    const state = await pool.query<{ cursor: string | null; lease_owner: string | null }>(
      "SELECT cursor, lease_owner FROM github_webhook_redelivery_state WHERE id = 1",
    );
    expect(state.rows[0]).toEqual({ cursor: null, lease_owner: null });
  });

  test("accepts pagination under a GitHub Enterprise API path prefix", async () => {
    const previousApiUrl = process.env.GITHUB_API_URL;
    process.env.GITHUB_API_URL = "https://ghe.example/api/v3";
    try {
      const calls: Array<{ url: string; method: string }> = [];
      const next =
        "https://ghe.example/api/v3/app/hook/deliveries?per_page=100&cursor=enterprise-next";
      await runWebhookRedeliveryPass(pool, {
        now: NOW,
        owner: "worker-a",
        appJwt: "test-jwt",
        maxPages: 1,
        maxRedeliveries: 0,
        fetchImpl: fetchQueue(
          [page([failedDelivery()], { link: `<${next}>; rel="next"` })],
          calls,
        ),
      });
      expect(calls[0]?.url).toStartWith(
        "https://ghe.example/api/v3/app/hook/deliveries?",
      );
      const state = await pool.query<{ cursor: string | null }>(
        "SELECT cursor FROM github_webhook_redelivery_state WHERE id = 1",
      );
      expect(state.rows[0]?.cursor).toBe("enterprise-next");
    } finally {
      if (previousApiUrl === undefined) delete process.env.GITHUB_API_URL;
      else process.env.GITHUB_API_URL = previousApiUrl;
    }
  });

  test("rejects an oversized streamed delivery list before buffering it", async () => {
    const oversized = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(1_000_001));
          controller.close();
        },
      }),
      {
        headers: {
          "x-ratelimit-remaining": "5000",
          "x-ratelimit-reset": String(Math.floor(NOW.getTime() / 1_000) + 3_600),
        },
      },
    );
    let category: string | undefined;
    try {
      await runWebhookRedeliveryPass(pool, {
        now: NOW,
        owner: "worker-a",
        appJwt: "test-jwt",
        fetchImpl: fetchQueue([oversized], []),
      });
    } catch (error) {
      category = (error as { category?: string }).category;
    }
    expect(category).toBe("oversized_response");
  });

  test("reserves the GitHub rate limit and lets only one worker own a scan", async () => {
    const reset = Math.floor(NOW.getTime() / 1_000) + 600;
    const calls: Array<{ url: string; method: string }> = [];
    const first = await runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-a",
      appJwt: "test-jwt",
      fetchImpl: fetchQueue(
        [page([failedDelivery()], {
          "x-ratelimit-remaining": "10",
          "x-ratelimit-reset": String(reset),
        })],
        calls,
      ),
    });
    expect(first.requested).toBe(0);
    expect(first.rateLimitedUntil).toEqual(new Date(reset * 1_000));

    const skipped = await runWebhookRedeliveryPass(pool, {
      now: new Date(NOW.getTime() + 60_000),
      owner: "worker-b",
      appJwt: "test-jwt",
      fetchImpl: (() => {
        throw new Error("rate-limited scan should not fetch");
      }) as unknown as typeof fetch,
    });
    expect(skipped.claimed).toBe(false);
  });

  test("stops redelivery requests when the POST consumes the rate-limit reserve", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const secondFailure = failedDelivery({ id: 201, guid: "second-guid" });
    const result = await runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-a",
      appJwt: "test-jwt",
      fetchImpl: fetchQueue(
        [
          page([failedDelivery(), secondFailure]),
          new Response(null, {
            status: 429,
            headers: { "retry-after": "120", "x-ratelimit-remaining": "0" },
          }),
        ],
        calls,
      ),
    });

    expect(result.requested).toBe(1);
    expect(result.retryable).toBe(1);
    expect(result.rateLimitedUntil).toEqual(new Date(NOW.getTime() + 120_000));
    expect(calls.map((call) => call.method)).toEqual(["GET", "POST"]);
  });

  test("budgets POST requests from the reported rate-limit remainder", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const secondFailure = failedDelivery({ id: 201, guid: "second-guid" });
    const result = await runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-a",
      appJwt: "test-jwt",
      fetchImpl: fetchQueue(
        [
          page([failedDelivery(), secondFailure], { "x-ratelimit-remaining": "26" }),
          new Response(null, { status: 202 }),
        ],
        calls,
      ),
    });

    expect(result.requested).toBe(1);
    expect(calls.map((call) => call.method)).toEqual(["GET", "POST"]);
  });

  test("releases the scan lease after an App authentication failure", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    let category: string | undefined;
    try {
      await runWebhookRedeliveryPass(pool, {
        now: NOW,
        owner: "worker-a",
        appJwt: "test-jwt",
        fetchImpl: fetchQueue([
          new Response(null, {
            status: 403,
            headers: {
              "x-ratelimit-remaining": "4999",
              "x-ratelimit-reset": String(Math.floor(NOW.getTime() / 1_000) + 600),
            },
          }),
        ], calls),
      });
    } catch (error) {
      category = (error as { category?: string }).category;
    }
    expect(category).toBe("api");
    const state = await pool.query<{
      lease_owner: string | null;
      rate_limited_until: Date | null;
      last_error_category: string | null;
    }>(
      `SELECT lease_owner, rate_limited_until, last_error_category
         FROM github_webhook_redelivery_state
        WHERE id = 1`,
    );
    expect(state.rows[0]).toEqual({
      lease_owner: null,
      rate_limited_until: null,
      last_error_category: "api",
    });

    const retry = await runWebhookRedeliveryPass(pool, {
      now: new Date(NOW.getTime() + 60_000),
      owner: "worker-b",
      appJwt: "test-jwt",
      fetchImpl: fetchQueue([page([])], calls),
    });
    expect(retry.claimed).toBe(true);
  });

  test("allows only one worker to hold the scan lease", async () => {
    let releaseFetch: (() => void) | undefined;
    let fetchStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });
    const blockedFetch = (async () => {
      fetchStarted?.();
      await new Promise<void>((resolve) => {
        releaseFetch = resolve;
      });
      return page([]);
    }) as unknown as typeof fetch;

    const first = runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-a",
      appJwt: "test-jwt",
      fetchImpl: blockedFetch,
    });
    await started;
    const second = await runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-b",
      appJwt: "test-jwt",
      fetchImpl: (() => {
        throw new Error("second worker should not fetch");
      }) as unknown as typeof fetch,
    });
    expect(second.claimed).toBe(false);
    releaseFetch?.();
    expect((await first).claimed).toBe(true);
  });

  test("cancels an in-flight redelivery and releases the scan lease", async () => {
    const controller = new AbortController();
    let postStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      postStarted = resolve;
    });
    let call = 0;
    const blockedPost = (async (_input: string | URL | Request, init?: RequestInit) => {
      call += 1;
      if (call === 1) return page([failedDelivery()]);
      postStarted?.();
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("cancelled", "AbortError")),
          { once: true },
        );
      });
    }) as typeof fetch;

    const pass = runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-a",
      appJwt: "test-jwt",
      fetchImpl: blockedPost,
      signal: controller.signal,
    });
    await started;
    controller.abort();

    let category: string | undefined;
    try {
      await pass;
    } catch (error) {
      category = (error as { category?: string }).category;
    }
    expect(category).toBe("aborted");
    const state = await pool.query<{
      lease_owner: string | null;
      last_error_category: string | null;
    }>(
      `SELECT lease_owner, last_error_category
         FROM github_webhook_redelivery_state
        WHERE id = 1`,
    );
    expect(state.rows[0]).toEqual({
      lease_owner: null,
      last_error_category: "aborted",
    });
    const delivery = await pool.query<{ request_attempts: number; request_state: string }>(
      `SELECT request_attempts, request_state
         FROM github_webhook_delivery_recoveries
        WHERE delivery_id = '101'`,
    );
    expect(delivery.rows[0]).toEqual({ request_attempts: 1, request_state: "requesting" });

    const retryController = new AbortController();
    let retryPostStarted: (() => void) | undefined;
    const retryStarted = new Promise<void>((resolve) => {
      retryPostStarted = resolve;
    });
    let retryCall = 0;
    const blockedRetry = (async (_input: string | URL | Request, init?: RequestInit) => {
      retryCall += 1;
      if (retryCall === 1) return page([failedDelivery()]);
      retryPostStarted?.();
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("cancelled", "AbortError")),
          { once: true },
        );
      });
    }) as typeof fetch;
    const retryPass = runWebhookRedeliveryPass(pool, {
      now: new Date(NOW.getTime() + 11 * 60_000),
      owner: "worker-b",
      appJwt: "test-jwt",
      fetchImpl: blockedRetry,
      signal: retryController.signal,
    });
    await retryStarted;
    retryController.abort();
    await expect(retryPass).rejects.toMatchObject({ category: "aborted" });

    const repairCalls: Array<{ url: string; method: string }> = [];
    const repaired = await runWebhookRedeliveryPass(pool, {
      now: new Date(NOW.getTime() + 22 * 60_000),
      owner: "worker-c",
      appJwt: "test-jwt",
      fetchImpl: fetchQueue([page([failedDelivery()])], repairCalls),
    });
    expect(repaired.exhausted).toBe(1);
    expect(repaired.requested).toBe(0);
    expect(repairCalls.map((entry) => entry.method)).toEqual(["GET"]);
    const repairedDelivery = await pool.query<{
      request_attempts: number;
      request_state: string;
      last_error_category: string;
    }>(
      `SELECT request_attempts, request_state, last_error_category
         FROM github_webhook_delivery_recoveries
        WHERE delivery_id = '101'`,
    );
    expect(repairedDelivery.rows[0]).toEqual({
      request_attempts: 2,
      request_state: "exhausted",
      last_error_category: "ambiguous_limit",
    });
  });

  test("prunes payload-free recovery metadata after the bounded retention window", async () => {
    await pool.query(
      `INSERT INTO github_webhook_delivery_recoveries
         (delivery_id, delivery_guid, delivered_at, event, redelivery, outcome)
       VALUES ('1', 'expired-guid', $1, 'pull_request', false, 'success')`,
      [new Date(NOW.getTime() - 31 * 24 * 60 * 60 * 1_000)],
    );
    await runWebhookRedeliveryPass(pool, {
      now: NOW,
      owner: "worker-a",
      appJwt: "test-jwt",
      fetchImpl: fetchQueue([page([])], []),
    });
    const remaining = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM github_webhook_delivery_recoveries",
    );
    expect(remaining.rows[0]?.count).toBe("0");
  });
});
