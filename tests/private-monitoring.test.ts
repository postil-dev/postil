import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import type { Pool } from "pg";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEphemeralDatabase, type EphemeralDatabase } from "./ephemeral-database";
import { ilertEventTransport, withFallbackTransport } from "@/lib/operator-notifications";
import type {
  OperatorNotification,
  OperatorNotificationTransport,
} from "@/lib/operator-notifications";
import { runOpenRouterCapMonitoringChecks } from "@/lib/openrouter-cap-monitoring";
import { NON_OPERATIONAL_REVIEW_FAILURE_MESSAGES } from "@/lib/review-outcome";
import {
  acquirePrivateMonitorLease,
  checkOutstandingOperationalReviews,
  claimPrivateMonitoringNotifications,
  deliverExternalMonitorHeartbeat,
  deliverPrivateMonitoringNotification,
  finishPrivateMonitoringPass,
  heartbeatFailureDue,
  getPrivateMonitoringDashboard,
  markMonitorPassAlertSent,
  matchingMonitoringDeliveryReceipt,
  monitorPassAlertBucket,
  recordMonitorPassFailure,
  recordMonitorPassSuccess,
  recordServiceHeartbeat,
  runDatabaseMonitoringChecks as runDatabaseMonitoringChecksWithGitHub,
  runPublicMonitoringChecks,
  sendMonitorPassFailureNotification,
  startPrivateMonitoringPass,
  type MonitorPassFailureState,
  type PrivateMonitoringCheck,
} from "@/lib/private-monitoring";

const TEST_URL = process.env.POSTIL_TEST_DATABASE_URL;
const describeDb = TEST_URL ? describe : describe.skip;
const NOW = new Date("2026-07-19T12:00:00.000Z");
const BUCKET = new Date("2026-07-19T12:00:00.000Z");

const livePullRequest = { number: 1, draft: false, headSha: "a".repeat(40) };
const repository = { repositoryId: 1, githubRepositoryId: "900001", installationId: 1, repoFullName: "example/service" };
const emptyPage = { pullRequests: [], nextPage: null };

async function runDatabaseMonitoringChecks(
  pool: Pool,
  options: Parameters<typeof runDatabaseMonitoringChecksWithGitHub>[1] = {},
) {
  return runDatabaseMonitoringChecksWithGitHub(pool, {
    github: {
      getInstallationToken: async () => crypto.randomUUID(),
      listOpenPullRequestHeadsPage: async (_token, repoFullName, page) => {
        const result = await pool.query<{ pr_number: number; head_sha: string }>(
          `SELECT DISTINCT ON (review.pr_number) review.pr_number, review.head_sha FROM reviews review
           JOIN repositories repository ON repository.id = review.repository_id
           WHERE repository.full_name = $1 ORDER BY review.pr_number, review.id DESC`,
          [repoFullName],
        );
        return {
          pullRequests: result.rows.slice((page - 1) * 100, page * 100).map((row) => ({
            number: row.pr_number, headSha: row.head_sha, draft: false,
          })),
          nextPage: result.rows.length > page * 100 ? page + 1 : null,
        };
      },
    },
    ...options,
  });
}

describe("outstanding operational review visibility", () => {
  const pool = {
    query: async (_sql: string, values: string[]) => ({ rows: [{ count: String(
      JSON.parse(values[0]!).filter((head: { headSha: string }) => head.headSha === livePullRequest.headSha).length,
    ) }] }),
  } as unknown as Pool;
  const github = {
    getInstallationToken: async () => crypto.randomUUID(),
    listOpenPullRequestHeadsPage: async () => ({ pullRequests: [livePullRequest], nextPage: null }),
  };

  test("matches live non-draft heads and observes reopening without cached closure", async () => {
    for (const [pullRequests, healthy] of [
      [[], true], [[livePullRequest], false], [[{ ...livePullRequest, draft: true }], true],
      [[{ ...livePullRequest, headSha: "c".repeat(40) }], true], [[livePullRequest], false],
    ] as const) {
      expect(await checkOutstandingOperationalReviews(pool, [repository], { github: {
        ...github, listOpenPullRequestHeadsPage: async () => ({ pullRequests: [...pullRequests], nextPage: null }),
      } })).toMatchObject({ healthy });
    }
  });

  test("authentication and listing failures remain unknown and unhealthy", async () => {
    for (const failingStep of ["authentication", "listing"]) {
      const result = await checkOutstandingOperationalReviews(pool, [repository], { github: {
        getInstallationToken: async () => {
          if (failingStep === "authentication") throw new Error("Authentication unavailable");
          return crypto.randomUUID();
        },
        listOpenPullRequestHeadsPage: async () => { throw new Error("GitHub unavailable"); },
      } });
      expect(result.healthy).toBe(false);
      expect(result.detail).toContain("1 repository listings could not be verified");
    }
  });

  test("limits all repositories to twenty pages and four concurrent requests with shared authentication", async () => {
    let active = 0;
    let maximumActive = 0;
    let calls = 0;
    let tokens = 0;
    const result = await checkOutstandingOperationalReviews(pool,
      Array.from({ length: 21 }, (_, index) => ({ ...repository,
        repositoryId: index + 1, repoFullName: `example/service-${index}`,
      })), { github: {
        getInstallationToken: async () => {
          tokens += 1;
          await new Promise((resolve) => setTimeout(resolve, 1));
          return crypto.randomUUID();
        },
        listOpenPullRequestHeadsPage: async () => {
          calls += 1;
          maximumActive = Math.max(maximumActive, ++active);
          await new Promise((resolve) => setTimeout(resolve, 1));
          active -= 1;
          return emptyPage;
        },
      } });
    expect(calls).toBe(20);
    expect(tokens).toBe(1);
    expect(maximumActive).toBe(4);
    expect(result.healthy).toBe(false);
    expect(result.detail).toContain("Repository or page budget exceeded");
  });

  test("pagination shares the global budget instead of granting twenty pages per repository", async () => {
    let calls = 0;
    const result = await checkOutstandingOperationalReviews(pool,
      Array.from({ length: 4 }, (_, index) => ({ ...repository,
        repositoryId: index + 1, repoFullName: `example/service-${index}`,
      })), { github: { ...github, listOpenPullRequestHeadsPage: async (_token, _repo, page) => {
        calls += 1;
        return { pullRequests: [{ ...livePullRequest, number: page }], nextPage: page + 1 };
      } } });
    expect(calls).toBe(20);
    expect(result.healthy).toBe(false);
    expect(result.detail).toContain("4 repository listings could not be verified");
    expect(result.detail).toContain("page budget exceeded");
  });

  test("page two failures are matched and partial listings cannot establish recovery", async () => {
    for (const failSecondPage of [false, true]) {
      const pages: number[] = [];
      const result = await checkOutstandingOperationalReviews(pool, [repository], { github: {
        ...github, listOpenPullRequestHeadsPage: async (_token, _repo, page) => {
          pages.push(page);
          if (page === 2 && failSecondPage) throw new Error("Listing unavailable");
          return page === 1 ? {
            pullRequests: Array.from({ length: 100 }, (_, index) => ({
              ...livePullRequest, number: index + 2, headSha: "c".repeat(40),
            })), nextPage: 2,
          } : { pullRequests: [livePullRequest], nextPage: null };
        },
      } });
      expect(pages).toEqual([1, 2]);
      expect(result.healthy).toBe(false);
      expect(result.detail).toContain(failSecondPage
        ? "1 repository listings could not be verified" : "1 unresolved terminal review failures");
    }
  });

  test("conflicting duplicate heads or draft states remain unknown and exact duplicates count once", async () => {
    for (const duplicate of [livePullRequest, { ...livePullRequest, draft: true },
      { ...livePullRequest, headSha: "c".repeat(40) }]) {
      const result = await checkOutstandingOperationalReviews(pool, [repository], { github: {
        ...github, listOpenPullRequestHeadsPage: async (_token, _repo, page) => ({
          pullRequests: [page === 1 ? livePullRequest : duplicate], nextPage: page === 1 ? 2 : null,
        }),
      } });
      expect(result.healthy).toBe(false);
      expect(result.detail).toContain(duplicate === livePullRequest
        ? "1 unresolved terminal review failures" : "1 repository listings could not be verified");
    }
  });

  test("cancellation bounds authentication and page readers that ignore abort", async () => {
    for (const phase of ["authentication", "listing"]) {
      const controller = new AbortController();
      let tokens = 0;
      let pages = 0;
      const blocked = { github: {
        getInstallationToken: async () => {
          tokens += 1;
          if (phase === "authentication") {
            queueMicrotask(() => controller.abort());
            return new Promise<string>(() => undefined);
          }
          return crypto.randomUUID();
        },
        listOpenPullRequestHeadsPage: async () => {
          pages += 1;
          queueMicrotask(() => controller.abort());
          return new Promise<never>(() => undefined);
        },
      }, signal: controller.signal };
      const repositories = Array.from({ length: 6 }, (_, index) => ({
        ...repository, repositoryId: index + 1, repoFullName: `example/service-${index}`,
      }));
      const result = await checkOutstandingOperationalReviews(pool, repositories, blocked);
      expect(result.healthy).toBe(false);
      expect(result.detail).toContain("6 repository listings could not be verified");
      expect(tokens).toBe(1);
      expect(pages).toBe(phase === "listing" ? 4 : 0);
      expect(await checkOutstandingOperationalReviews(pool, repositories, blocked)).toMatchObject({ healthy: false });
      expect(tokens).toBe(1);
    }
  });

  test("deadline expiry and failed database matching cannot report recovery", async () => {
    const result = await checkOutstandingOperationalReviews(pool, [repository], {
      signal: AbortSignal.timeout(5), github: {
        ...github, listOpenPullRequestHeadsPage: async () => new Promise(() => undefined),
      },
    });
    expect(result.healthy).toBe(false);
    expect(result.detail).toContain("1 repository listings could not be verified");
    for (const query of [async () => { throw new Error("Database unavailable"); },
      async () => new Promise<never>(() => undefined)]) {
      expect(await checkOutstandingOperationalReviews({ query } as unknown as Pool, [repository], {
        signal: AbortSignal.timeout(5), github,
      })).toMatchObject({ healthy: false, detail: expect.stringContaining("matching could not be verified") });
    }
  });
});

describe("private monitoring public probes", () => {
  test("records external heartbeat delivery only after a successful response", async () => {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    let redirect: RequestRedirect | undefined;
    const pool = {
      query: async (text: string, values: unknown[]) => {
        queries.push({ text, values });
        return { rowCount: 1, rows: [] };
      },
    } as unknown as Pool;
    const result = await deliverExternalMonitorHeartbeat(pool, {
      url: "https://beat.example.test/api/pings/example",
      instanceId: "monitor-a",
      now: NOW,
      fetchImpl: async (_input, init) => {
        redirect = init?.redirect;
        return new Response(null, { status: 204 });
      },
    });

    expect(result).toBe("delivered");
    expect(redirect).toBe("error");
    expect(queries).toHaveLength(2);
    expect(queries[0]?.text).toContain("INSERT INTO service_heartbeats");
    expect(queries[0]?.values).toEqual([
      "monitor-heartbeat-delivery",
      "monitor-a",
      NOW,
    ]);
    expect(queries[1]?.text).toContain("heartbeat_delivery_error = EXCLUDED.heartbeat_delivery_error");
    expect(queries[1]?.values).toEqual([1, null, NOW]);
  });

  test("does not record an external heartbeat when delivery fails or is disabled", async () => {
    let queryCount = 0;
    let fetchCount = 0;
    const pool = {
      query: async () => {
        queryCount += 1;
        return { rowCount: 1, rows: [] };
      },
    } as unknown as Pool;

    expect(
      await deliverExternalMonitorHeartbeat(pool, {
        url: undefined,
        instanceId: "monitor-a",
        fetchImpl: async () => {
          fetchCount += 1;
          return new Response(null, { status: 204 });
        },
      }),
    ).toBe("disabled");
    await expect(
      deliverExternalMonitorHeartbeat(pool, {
        url: "https://beat.example.test/api/pings/example",
        instanceId: "monitor-a",
        fetchImpl: async () => {
          fetchCount += 1;
          return new Response(null, { status: 503 });
        },
      }),
    ).rejects.toThrow("external monitor heartbeat returned HTTP 503");
    await expect(
      deliverExternalMonitorHeartbeat(pool, {
        url: "http://beat.example.test/api/pings/example",
        instanceId: "monitor-a",
      }),
    ).rejects.toThrow(
      "external monitor heartbeat URL must use HTTPS without URL user info",
    );

    expect(fetchCount).toBe(1);
    // The rejected ping records its reason; no heartbeat receipt is written.
    expect(queryCount).toBe(1);
  });

  test("alerts once in every six-hour database-outage bucket", () => {
    let state: MonitorPassFailureState = {
      bucket: null,
      failuresInBucket: 0,
      lastAlertBucket: null,
    };
    let failure = recordMonitorPassFailure(state, NOW);
    expect(failure.shouldAlert).toBe(false);
    failure = recordMonitorPassFailure(failure.state, new Date(NOW.getTime() + 1_000));
    expect(failure.shouldAlert).toBe(true);
    state = markMonitorPassAlertSent(failure.state);

    failure = recordMonitorPassFailure(state, new Date(NOW.getTime() + 2_000));
    expect(failure.shouldAlert).toBe(false);
    state = recordMonitorPassSuccess(failure.state);
    failure = recordMonitorPassFailure(state, new Date(NOW.getTime() + 3_000));
    failure = recordMonitorPassFailure(failure.state, new Date(NOW.getTime() + 4_000));
    expect(failure.shouldAlert).toBe(false);

    const nextBucket = new Date(NOW.getTime() + 6 * 60 * 60 * 1_000);
    failure = recordMonitorPassFailure(failure.state, nextBucket);
    expect(failure.shouldAlert).toBe(false);
    failure = recordMonitorPassFailure(
      failure.state,
      new Date(nextBucket.getTime() + 1_000),
    );
    expect(failure.shouldAlert).toBe(true);
  });

  test("sends monitor-pass alerts without the database outbox", async () => {
    const sent: OperatorNotification[] = [];
    const bucket = monitorPassAlertBucket(NOW);
    await sendMonitorPassFailureNotification({
      recipient: "operator@example.test",
      publicOrigin: "https://postil.dev",
      bucket,
      failureCount: 2,
      observedAt: NOW,
      transport: {
        async send(notification) {
          sent.push(notification);
          return { messageId: "monitor-alert" };
        },
      },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.idempotencyKey).toContain(bucket.toISOString());
    expect(sent[0]?.content.title).toBe("Monitoring pass failed");
    expect(sent[0]?.content.details).toContainEqual({
      label: "Evidence",
      value: "2 consecutive monitor passes did not complete.",
    });
    expect(sent[0]?.content.details).toContainEqual({
      label: "Affected capability",
      value: "Private production monitoring",
    });
    expect(sent[0]?.content.summary).not.toContain("GitHub");

    expect(
      monitorPassAlertBucket(new Date(bucket.getTime() + 1_000)).getTime(),
    ).toBe(bucket.getTime());
    expect(
      monitorPassAlertBucket(
        new Date(bucket.getTime() + 6 * 60 * 60 * 1_000),
      ).getTime(),
    ).not.toBe(bucket.getTime());
  });

  test("keeps operational probe results inside the service", async () => {
    const calls: string[] = [];
    const fetchImpl = async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(String(input));
      calls.push(url.toString());
      if (url.hostname === "www.postil.dev") {
        return new Response(null, {
          status: 308,
          headers: { location: `https://postil.dev${url.pathname}${url.search}` },
        });
      }
      if (url.pathname === "/about") {
        return new Response(null, {
          status: 308,
          headers: { location: "/why-postil" },
        });
      }
      if (url.pathname === "/robots.txt") {
        return new Response(
          "User-Agent: *\nAllow: /\nSitemap: https://postil.dev/sitemap.xml\n",
        );
      }
      if (url.pathname === "/api/health/dependencies") {
        return Response.json({ ok: true, database: "up" });
      }
      const headers = ["/login", "/api/health"].includes(url.pathname)
        ? { "x-robots-tag": "noindex, nofollow" }
        : undefined;
      return new Response("ok", { status: 200, headers });
    };

    const checks = await runPublicMonitoringChecks("https://postil.dev", fetchImpl);
    expect(checks).toHaveLength(10);
    expect(checks.every((check) => check.healthy)).toBe(true);
    expect(calls).toContain("https://postil.dev/api/health/dependencies");
    expect(calls).toContain("https://www.postil.dev/docs?utm_source=monitor");
  });

  test("turns a failed request into a bounded private incident input", async () => {
    const delays: number[] = [];
    const checks = await runPublicMonitoringChecks(
      "https://example.test",
      async (input) => {
        if (String(input).endsWith("/api/health/dependencies")) {
          throw new Error("simulated dependency failure");
        }
        if (String(input).endsWith("/about")) {
          return new Response(null, {
            status: 308,
            headers: { location: "https://example.test/why-postil" },
          });
        }
        if (String(input).endsWith("/robots.txt")) {
          return new Response(
            "User-Agent: *\nAllow: /\nSitemap: https://example.test/sitemap.xml\n",
          );
        }
        return new Response("ok", {
          headers: { "x-robots-tag": "noindex, nofollow" },
        });
      },
      {
        sleep: async (milliseconds) => {
          delays.push(milliseconds);
        },
      },
    );
    const failed = checks.find((check) => check.key === "public-dependencies");
    expect(failed).toMatchObject({
      healthy: false,
      severity: "critical",
      attempts: 3,
    });
    expect(failed?.attemptFailures).toHaveLength(2);
    expect(failed?.detail).toContain("Failed 3 attempts");
    expect(failed?.detail.length).toBeLessThanOrEqual(1_000);
    expect(delays).toEqual([2_000, 5_000]);
    expect(checks.filter((check) => !check.healthy)).toHaveLength(1);
  });

  test("retries transient probe failures and records the recovered attempts", async () => {
    const attemptsByPath = new Map<string, number>();
    const delays: number[] = [];
    const checks = await runPublicMonitoringChecks(
      "https://example.test",
      async (input) => {
        const url = new URL(String(input));
        const attempt = (attemptsByPath.get(url.pathname) ?? 0) + 1;
        attemptsByPath.set(url.pathname, attempt);
        if (url.pathname === "/" && attempt === 1) {
          return new Response("upstream unavailable", { status: 503 });
        }
        if (url.pathname === "/favicon.ico" && attempt < 3) {
          throw new Error("connection reset");
        }
        if (url.pathname === "/about") {
          return new Response(null, {
            status: 308,
            headers: { location: "https://example.test/why-postil" },
          });
        }
        if (url.pathname === "/robots.txt") {
          return new Response(
            "User-Agent: *\nAllow: /\nSitemap: https://example.test/sitemap.xml\n",
          );
        }
        if (url.pathname === "/api/health/dependencies") {
          return Response.json({ ok: true, database: "up" });
        }
        return new Response("ok", {
          headers: { "x-robots-tag": "noindex, nofollow" },
        });
      },
      {
        sleep: async (milliseconds) => {
          delays.push(milliseconds);
        },
      },
    );

    expect(checks.every((check) => check.healthy)).toBe(true);
    const site = checks.find((check) => check.key === "public-site");
    expect(site).toMatchObject({ severity: "critical", attempts: 2 });
    expect(site?.attemptFailures).toEqual([
      "https://example.test/ returned HTTP 503.",
    ]);
    expect(site?.detail).toBe(
      "https://example.test/ returned HTTP 200. Recovered on attempt 2 after: https://example.test/ returned HTTP 503.",
    );
    const favicon = checks.find((check) => check.key === "public-favicon");
    expect(favicon).toMatchObject({ severity: "warning", attempts: 3 });
    expect(favicon?.attemptFailures).toHaveLength(2);
    expect(favicon?.attemptFailures?.[0]).toBe("https://example.test/favicon.ico request failed: connection reset");
    expect(checks.find((check) => check.key === "public-liveness")?.attempts).toBe(1);
    expect(delays).toEqual([2_000, 2_000, 5_000]);
  });

  test("fails a deterministic mismatch without retry and keeps hygiene probes at warning", async () => {
    let redirectAttempts = 0;
    let notFoundAttempts = 0;
    const checks = await runPublicMonitoringChecks(
      "https://example.test",
      async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/about") {
          redirectAttempts += 1;
          return new Response(null, {
            status: 308,
            headers: { location: "https://example.test/elsewhere" },
          });
        }
        if (url.pathname === "/sitemap.xml") {
          notFoundAttempts += 1;
          return new Response("missing", { status: 404 });
        }
        if (url.pathname === "/robots.txt") {
          return new Response(
            "User-Agent: *\nAllow: /\nSitemap: https://example.test/sitemap.xml\n",
          );
        }
        if (url.pathname === "/api/health/dependencies") {
          return Response.json({ ok: true, database: "up" });
        }
        return new Response("ok", {
          headers: { "x-robots-tag": "noindex, nofollow" },
        });
      },
      { sleep: async () => undefined },
    );

    const redirect = checks.find((check) => check.key === "redirect-about");
    expect(redirect).toMatchObject({
      healthy: false,
      severity: "warning",
      attempts: 1,
      attemptFailures: [],
    });
    expect(redirectAttempts).toBe(1);
    const sitemap = checks.find((check) => check.key === "public-sitemap");
    expect(sitemap).toMatchObject({ healthy: false, severity: "warning", attempts: 1 });
    expect(notFoundAttempts).toBe(1);
    const severities = Object.fromEntries(checks.map((check) => [check.key, check.severity]));
    expect(severities).toEqual({
      "public-site": "critical",
      "public-liveness": "critical",
      "public-dependencies": "critical",
      "public-sitemap": "warning",
      "public-favicon": "warning",
      "public-robots": "warning",
      "redirect-about": "warning",
      "noindex-login": "warning",
      "noindex-api-health": "warning",
    });
  });

  test("records the provider's reason when heartbeat delivery is rejected", async () => {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const pool = {
      query: async (text: string, values: unknown[]) => {
        queries.push({ text, values });
        return { rowCount: 1, rows: [] };
      },
    } as unknown as Pool;

    await expect(
      deliverExternalMonitorHeartbeat(pool, {
        url: "https://beat.example.test/api/pings/example",
        instanceId: "monitor-a",
        now: NOW,
        fetchImpl: async () =>
          new Response("402: Your account currently has no access to the heartbeat feature", {
            status: 402,
          }),
      }),
    ).rejects.toThrow(
      "external monitor heartbeat returned HTTP 402: 402: Your account currently has no access to the heartbeat feature",
    );

    expect(queries).toHaveLength(1);
    expect(queries[0]?.text).toContain("heartbeat_delivery_error = EXCLUDED.heartbeat_delivery_error");
    expect(queries[0]?.values).toEqual([
      1,
      "external monitor heartbeat returned HTTP 402: 402: Your account currently has no access to the heartbeat feature",
      NOW,
    ]);
  });
});

describeDb("operational review repository reconciliation", () => {
  let db: EphemeralDatabase;
  beforeAll(async () => { db = await createEphemeralDatabase("monitor_open_heads"); }, 120_000);
  afterAll(async () => { await db?.drop(); }, 30_000);

  test("118 historical failures across eleven repositories clear after two current heads recover", async () => {
    const pool = db.pool;
    const installation = await pool.query<{ id: number }>(
      `INSERT INTO installations (github_installation_id, account_login, account_type)
       VALUES (900040, 'monitor-heads', 'Organization') RETURNING id`,
    );
    const repositories = await pool.query<{ id: number; full_name: string; github_id: string }>(
      `INSERT INTO repositories (installation_id, github_repo_id, full_name, enabled)
       SELECT $1, 900040000 + n, 'monitor-heads/repository-' || n, true
         FROM generate_series(1, 11) AS n RETURNING id, full_name, github_repo_id::text AS github_id`,
      [installation.rows[0]!.id],
    );
    const fixture = Array.from({ length: 118 }, (_, index) => ({
      repositoryId: repositories.rows[index % 11]!.id, prNumber: index + 1,
    }));
    await pool.query(
      `INSERT INTO reviews (repository_id, pr_number, head_sha, base_sha, status, envelope, queued_at, finished_at)
       SELECT "repositoryId", "prNumber", $2, $3,
         CASE WHEN "prNumber" = 2 THEN 'completed' ELSE 'failed' END::review_status,
         CASE WHEN "prNumber" = 2 THEN $4::jsonb ELSE NULL END,
         now() - interval '90 days', now() - interval '90 days'
       FROM jsonb_to_recordset($1::jsonb) AS fixture("repositoryId" integer, "prNumber" integer)
       ORDER BY "prNumber"`,
      [JSON.stringify(fixture), livePullRequest.headSha, "b".repeat(40),
        JSON.stringify({ findings: [{ path: ".postil/operational" }] })],
    );
    let openNumbers = [1, 2];
    let calls = 0;
    let tokens = 0;
    const check = async () => {
      calls = 0;
      tokens = 0;
      return (await runDatabaseMonitoringChecksWithGitHub(pool, { github: {
        getInstallationToken: async () => { tokens += 1; return crypto.randomUUID(); },
        listOpenPullRequestHeadsPage: async (_token, repoFullName, page, _signal, githubRepositoryId) => {
          calls += 1;
          expect(page).toBe(1);
          const repo = repositories.rows.find((row) => row.full_name === repoFullName)!;
          expect(githubRepositoryId).toBe(repo.github_id);
          return { nextPage: null, pullRequests: fixture.filter((row) =>
            row.repositoryId === repo.id && openNumbers.includes(row.prNumber)
          ).map((row) => ({ ...livePullRequest, number: row.prNumber })) };
        },
      } })).find((item) => item.key === "review-operational-failures")!;
    };
    const ranks = await pool.query<{ rank: number }>(
      `SELECT rank FROM (SELECT pr_number, row_number() OVER (ORDER BY id DESC)::int AS rank FROM reviews) ranked
       WHERE pr_number IN (1, 2) ORDER BY rank`,
    );
    expect(ranks.rows.map((row) => row.rank)).toEqual([117, 118]);
    expect(await check()).toMatchObject({ healthy: false, detail: expect.stringContaining("2 unresolved terminal review failures") });
    expect(calls).toBe(11);
    expect(tokens).toBe(1);
    openNumbers = [];
    expect(await check()).toMatchObject({ healthy: true });
    expect(calls).toBe(11);
    openNumbers = [1, 2];
    expect(await check()).toMatchObject({ healthy: false });
    await pool.query(
      `INSERT INTO reviews (repository_id, pr_number, head_sha, base_sha, status, envelope, queued_at, finished_at)
       SELECT repository_id, pr_number, head_sha, base_sha, 'completed', '{"findings":[]}'::jsonb, now(), now()
       FROM reviews WHERE pr_number IN (1, 2)`,
    );
    expect(await check()).toMatchObject({ healthy: true });
    expect(calls).toBe(11);
    const history = await pool.query<{ total: number; historical: number }>(
      `SELECT count(*)::int AS total,
         count(*) FILTER (WHERE finished_at < now() - interval '1 day')::int AS historical FROM reviews`,
    );
    expect(history.rows).toEqual([{ total: 120, historical: 118 }]);
    openNumbers = [3];
    expect(await check()).toMatchObject({ healthy: false, detail: expect.stringContaining("1 unresolved terminal review failures") });
    openNumbers = [];
    expect(await check()).toMatchObject({ healthy: true });
  });
});

describeDb("failed-job notification threshold", () => {
  let db: EphemeralDatabase;
  let pool: Pool;
  beforeAll(async () => {
    db = await createEphemeralDatabase("notification_threshold");
    pool = db.pool;
  }, 120_000);
  beforeEach(async () => {
    await pool.query("TRUNCATE private_monitor_incidents, private_monitor_incident_events, private_monitor_check_failures, private_monitor_runs, private_monitor_state, service_heartbeats RESTART IDENTITY");
  }, 30_000);
  afterAll(async () => { await db?.drop(); }, 30_000);

  test("ignores webhook pending age from deliveries whose dispatch jobs all failed", async () => {
    await pool.query(
      `INSERT INTO webhook_deliveries (delivery_id, event, action, payload, received_at)
       VALUES ('dead-delivery', 'pull_request', 'opened', '{}'::jsonb, now() - interval '2 hours')`,
    );
    const deadJob = await pool.query<{ id: number }>(
      `INSERT INTO jobs (kind, payload, status, run_after, max_attempts)
       VALUES ('webhook-dispatch', '{"deliveryId":"dead-delivery"}', 'failed', now(), 5) RETURNING id`,
    );
    const jobIds = [deadJob.rows[0]!.id];
    try {
      let check = (await runDatabaseMonitoringChecks(pool)).find(
        (candidate) => candidate.key === "webhook-dispatch-delay",
      );
      expect(check).toMatchObject({ healthy: true });

      await pool.query(
        `INSERT INTO webhook_deliveries (delivery_id, event, action, payload, received_at)
         VALUES ('live-delivery', 'pull_request', 'opened', '{}'::jsonb, now() - interval '2 hours')`,
      );
      const liveJob = await pool.query<{ id: number }>(
        `INSERT INTO jobs (kind, payload, status, run_after, max_attempts)
         VALUES ('webhook-dispatch', '{"deliveryId":"live-delivery"}', 'queued', now(), 5) RETURNING id`,
      );
      jobIds.push(liveJob.rows[0]!.id);
      check = (await runDatabaseMonitoringChecks(pool)).find(
        (candidate) => candidate.key === "webhook-dispatch-delay",
      );
      expect(check).toMatchObject({ healthy: false });
    } finally {
      await pool.query("DELETE FROM jobs WHERE id = ANY($1::int[])", [jobIds]);
      await pool.query("DELETE FROM webhook_deliveries WHERE delivery_id IN ('dead-delivery', 'live-delivery')");
    }
  });

  test("pages on the first recent failed job in both monitoring paths", async () => {
    const source = readFileSync(new URL("../.github/workflows/production-monitor.yml", import.meta.url), "utf8");
    const start = source.indexOf("            incident_found=0");
    const end = source.indexOf("            for status in queued running; do", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const policy = source.slice(start, end).replace(/^ {12}/gm, "");
    const directory = mkdtempSync(join(tmpdir(), "postil-failed-job-policy-"));
    const ids: number[] = [];
    try {
      mkdirSync(join(directory, ".cache"));
      for (const count of [0, 1, 2, 3, 4]) {
        if (count > 0) {
          const job = await pool.query<{ id: number }>(
            `INSERT INTO jobs (kind, payload, status, run_after)
             VALUES ('check-run-cleanup', '{}', 'failed', now()) RETURNING id`,
          );
          ids.push(job.rows[0]!.id);
        }
        const checks = await runDatabaseMonitoringChecks(pool);
        const check = checks.find((check) => check.key === "failed-jobs")!;
        if (count === 1) expect(checks.find((check) => check.key === "check-run-cleanup")).toMatchObject({ healthy: false });
        expect(checks.find((check) => check.key === "worker-heartbeat")).toMatchObject({ healthy: false });
        const expectedHealthy = count === 0;
        expect(check.healthy).toBe(expectedHealthy);
        const categories = ["operational_failure", "scorer_failure", "scorer_fallback", "model_fallback", "invalid_output", "failed_job"];
        const evaluate = (category: string, value: number | null) => {
          writeFileSync(join(directory, ".cache/metrics.out"), categories
            .filter((candidate) => candidate !== category || value !== null)
            .map((candidate) => `postil_review_incidents_30m{category="${candidate}"} ${candidate === category ? value : 0}`)
            .join("\n"));
          return spawnSync("bash", ["-c", `set -euo pipefail\n${policy}\nexit "${"${incident_found}"}"`], {
            cwd: directory, encoding: "utf8",
          }).status;
        };
        expect(evaluate("failed_job", count)).toBe(expectedHealthy ? 0 : 1);
        if (count === 0) {
          // Missing metrics fail closed; unrelated category policies retain their boundaries.
          expect(evaluate("failed_job", null)).toBe(1);
          for (const [category, limit] of [["operational_failure", 0], ["scorer_failure", 2], ["scorer_fallback", 2], ["model_fallback", 5], ["invalid_output", 2]] as const) {
            expect(evaluate(category, limit)).toBe(0);
            expect(evaluate(category, limit + 1)).toBe(1);
          }
        }
      }
    } finally {
      await pool.query("DELETE FROM jobs WHERE id = ANY($1::int[])", [ids]);
      rmSync(directory, { recursive: true });
    }
  });

  test("keeps default worker and stuck-queue outage checks immediate", async () => {
    const jobs = await pool.query<{ id: number }>(
      `INSERT INTO jobs (kind, payload, status, run_after, locked_at)
       VALUES ('check-run-cleanup', '{}', 'queued', now() - interval '31 minutes', NULL),
              ('check-run-cleanup', '{}', 'running', now() - interval '31 minutes', now() - interval '31 minutes')
       RETURNING id`,
    );
    try {
      await recordServiceHeartbeat(pool, "worker", "threshold-worker");
      await pool.query("UPDATE service_heartbeats SET observed_at = now() - interval '181 seconds' WHERE component = 'worker'");
      const checks = await runDatabaseMonitoringChecks(pool);
      for (const key of ["worker-heartbeat", "queued-job-age", "running-job-age"]) {
        expect(checks.find((check) => check.key === key)).toMatchObject({ healthy: false });
      }
      expect(checks.find((check) => check.key === "failed-jobs")).toMatchObject({ healthy: true });
    } finally {
      await pool.query("DELETE FROM jobs WHERE id = ANY($1::int[])", [jobs.rows.map((job) => job.id)]);
    }
  });

  test("does not count a job ended by a documented bound as a failed job", async () => {
    const jobs = await pool.query<{ id: number }>(
      `INSERT INTO jobs (kind, payload, status, run_after, last_error)
       VALUES ('review-feedback', '{}', 'failed', now(),
               'review feedback context identity or bounds are invalid: exceeds 20 actionable threads'),
              ('review-feedback', '{}', 'failed', now(), 'provider rejected the request')
       RETURNING id`,
    );
    try {
      let checks = await runDatabaseMonitoringChecks(pool);
      expect(checks.find((check) => check.key === "failed-jobs")).toMatchObject({ healthy: false });
      await pool.query("DELETE FROM jobs WHERE id = $1", [jobs.rows[1]!.id]);
      checks = await runDatabaseMonitoringChecks(pool);
      expect(checks.find((check) => check.key === "failed-jobs")).toMatchObject({ healthy: true });
    } finally {
      await pool.query("DELETE FROM jobs WHERE id = ANY($1::int[])", [jobs.rows.map((job) => job.id)]);
    }
  });

  test("reports a failed heartbeat delivery when it starts and then every six hours", () => {
    const sixHours = 6 * 60 * 60 * 1000;
    expect(heartbeatFailureDue(null, 0)).toBe(true);
    expect(heartbeatFailureDue(0, 1)).toBe(false);
    expect(heartbeatFailureDue(0, sixHours - 1)).toBe(false);
    expect(heartbeatFailureDue(0, sixHours)).toBe(true);
  });

  for (const seed of [7, 41, 137, 2026]) {
    test(`generated failed-job lifecycle with window expiry and legacy recovery (seed ${seed})`, async () => {
      let random = seed;
      const next = () => (random = (Math.imul(random, 1664525) + 1013904223) >>> 0);
      const minute = 60_000;
      const window = 30 * minute;
      // The prefix covers repeated passes and exact inclusive expiry; the suffix
      // guarantees resolution, a new single failure, and resolution again.
      const commands = [
        { advance: 0, add: seed % 2 }, { advance: minute, add: 1 },
        { advance: minute, add: 1 }, { advance: minute, add: 1 },
        { advance: minute, add: 0 }, { advance: 27 * minute, add: 0 },
        { advance: 1, add: 0 }, { advance: minute, add: 3 },
        ...Array.from({ length: 12 }, () => ({
          advance: [minute, 5 * minute, 31 * minute][next() % 3]!, add: next() % 5,
        })),
        { advance: 31 * minute, add: 0 },
        { advance: minute, add: 1 },
        { advance: 31 * minute, add: 0 },
      ];
      const jobs: { id: number; at: number }[] = [];
      const transitions: string[] = [];
      const delivered: string[] = [];
      const observations: { elapsed: number; count: number; transition: string | null }[] = [];
      let elapsed = 0;
      let state: "open" | "resolved" | null = seed % 2 ? "open" : null;
      let occurrences = state ? 1 : 0;
      let firstDetected = NOW;
      if (state) {
        // Represents an incident delivered under the legacy one-failure rule.
        await pool.query(
          `INSERT INTO private_monitor_incidents
             (key, "group", severity, summary, detail, opened_detail, state,
              occurrence_count, first_detected_at, last_detected_at, last_notified_at, updated_at)
           VALUES ('failed-jobs', 'queue', 'critical', 'Queue jobs are failing',
                   '1 count observed; threshold 0.', '1 count observed; threshold 0.', 'open', 1, $1, $1, $1, $1)`,
          [NOW],
        );
      }
      const transport: OperatorNotificationTransport = { async send() { return { messageId: "synthetic-delivery" }; } };
      try {
        for (const command of commands) {
          elapsed += command.advance;
          const now = new Date(NOW.getTime() + elapsed);
          for (let i = 0; i < command.add; i++) {
            const job = await pool.query<{ id: number }>(
              `INSERT INTO jobs (kind, payload, status, run_after)
               VALUES ('check-run-cleanup', '{}', 'failed', now()) RETURNING id`,
            );
            jobs.push({ id: job.rows[0]!.id, at: elapsed });
          }
          // Freeze SQL now() within this transaction so exact 30-minute and
          // 30-minute-plus-1ms boundaries do not depend on execution speed.
          const client = await pool.connect();
          let check: PrivateMonitoringCheck;
          try {
            await client.query("BEGIN");
            for (const job of jobs) {
              await client.query("UPDATE jobs SET run_after = now() - $2 * interval '1 millisecond' WHERE id = $1", [job.id, elapsed - job.at]);
            }
            const checks = await runDatabaseMonitoringChecks({ query: client.query.bind(client) } as unknown as Pool);
            check = checks.find((candidate) => candidate.key === "failed-jobs")!;
            await client.query("COMMIT");
          } catch (error) {
            await client.query("ROLLBACK");
            throw error;
          } finally { client.release(); }
          const count = jobs.filter((job) => elapsed - job.at <= window).length;
          const unhealthy = count > 0;
          expect(check!.healthy).toBe(!unhealthy);
          let transition: "opened" | "resolved" | null = null;
          if (unhealthy) {
            if (state !== "open") { transition = "opened"; occurrences = 0; firstDetected = now; }
            state = "open";
            occurrences++;
          } else if (state === "open") { state = "resolved"; transition = "resolved"; }
          if (transition) transitions.push(transition);
          observations.push({ elapsed, count, transition });
          expect(await acquirePrivateMonitorLease(pool, "history-monitor", now)).toBe(true);
          const pass = await startPrivateMonitoringPass(pool, "history-monitor", now, now);
          expect(pass).not.toBeNull();
          await finishPrivateMonitoringPass(pool, pass!, [check!], now);
          const incident = await pool.query("SELECT state, occurrence_count, first_detected_at FROM private_monitor_incidents WHERE key = 'failed-jobs'");
          if (state) expect(incident.rows[0]).toMatchObject({ state, occurrence_count: occurrences, first_detected_at: firstDetected });
          else expect(incident.rows).toHaveLength(0);
          const events = await pool.query("SELECT transition FROM private_monitor_incident_events WHERE key = 'failed-jobs' ORDER BY id");
          expect(events.rows.map((row) => row.transition)).toEqual(transitions);
          const notifications = await claimPrivateMonitoringNotifications(pool, "history-monitor", now);
          expect(notifications.map((notification) => notification.kind)).toEqual(transition ? [transition] : []);
          for (const notification of notifications) {
            delivered.push(notification.kind);
            await deliverPrivateMonitoringNotification(pool, notification, {
              recipient: "operator@example.test", publicOrigin: "https://postil.dev", transport, now,
            });
          }
          expect(await claimPrivateMonitoringNotifications(pool, "history-monitor", now)).toHaveLength(0);
          expect(delivered).toEqual(transitions);
          // Collection and reconciliation preserve every terminal failed job.
          const retained = await pool.query("SELECT count(*)::int AS count FROM jobs WHERE id = ANY($1::int[]) AND status = 'failed'", [jobs.map((job) => job.id)]);
          expect(retained.rows[0].count).toBe(jobs.length);
        }
        expect(transitions).toEqual(expect.arrayContaining(["opened", "resolved"]));
        expect(state).toBe("resolved");
        console.info(JSON.stringify({ seed, passes: commands.length, transitions, observations }));
      } finally {
        await pool.query("DELETE FROM jobs WHERE id = ANY($1::int[])", [jobs.map((job) => job.id)]);
      }
    }, 30_000);
  }

});

describeDb("private monitoring durability", () => {
  let db: EphemeralDatabase;
  let pool: Pool;

  beforeAll(
    async () => {
      db = await createEphemeralDatabase("private_monitoring");
      pool = db.pool;
    },
    120_000,
  );

  beforeEach(async () => {
    await pool.query(
      "TRUNCATE private_monitor_incidents, private_monitor_incident_events, private_monitor_check_failures, private_monitor_runs, private_monitor_state, service_heartbeats RESTART IDENTITY",
    );
    await pool.query(
      "TRUNCATE customer_notification_events, organizations RESTART IDENTITY CASCADE",
    );
  });

  afterAll(async () => {
    await db?.drop();
  }, 30_000);

  const receiptTransport: OperatorNotificationTransport = { async send() {
    return { messageId: "not-persisted", delivery: { transport: "email", fallbackUsed: true,
      primaryOutcome: "http_rejected", primaryHttpStatus: 402 } };
  } };
  async function openReceiptNotification() {
    expect(await acquirePrivateMonitorLease(pool, "monitor-a", NOW)).toBe(true);
    const pass = await startPrivateMonitoringPass(pool, "monitor-a", BUCKET, NOW);
    await finishPrivateMonitoringPass(pool, pass!, [{ key: "public-site", group: "availability",
      severity: "critical", healthy: false, summary: "Public site responds", detail: "Probe failed." }], NOW);
    return (await claimPrivateMonitoringNotifications(pool, "monitor-a", NOW))[0]!;
  }
  test("persists bounded receipt and legacy acknowledgment clears same-timestamp provenance", async () => {
    const notification = await openReceiptNotification();
    await deliverPrivateMonitoringNotification(pool, notification, {
      recipient: "operator@example.test", publicOrigin: "https://postil.dev", transport: receiptTransport, now: NOW,
    });
    const receipt = (await getPrivateMonitoringDashboard(pool)).incidents[0]!.lastDeliveryReceipt;
    expect(receipt).toEqual({ transport: "email", fallbackUsed: true, primaryOutcome: "http_rejected",
      primaryHttpStatus: 402, notificationKey: notification.notificationKey, acceptedAt: NOW.toISOString() });
    expect(JSON.stringify(receipt)).not.toContain("not-persisted");
    expect(matchingMonitoringDeliveryReceipt(receipt, "different-key", NOW)).toBeNull();
    expect(matchingMonitoringDeliveryReceipt(receipt, notification.notificationKey, new Date(NOW.getTime()+1))).toBeNull();
    await pool.query("UPDATE private_monitor_incidents SET last_notified_at = $1 WHERE key = 'public-site'", [NOW]);
    expect((await getPrivateMonitoringDashboard(pool)).incidents[0]!.lastDeliveryReceipt).toEqual(receipt);
    await pool.query(`UPDATE private_monitor_incidents SET pending_notification_key = 'legacy-reminder',
      pending_notification_kind = 'reminder' WHERE key = 'public-site'`);
    // The old worker acknowledges its pending key without writing either new column.
    await pool.query(`UPDATE private_monitor_incidents SET last_notified_at = $1,
      pending_notification_key = NULL, pending_notification_kind = NULL WHERE key = 'public-site'`, [NOW]);
    expect((await getPrivateMonitoringDashboard(pool)).incidents[0]!.lastDeliveryReceipt).toBeNull();
    expect((await pool.query("SELECT last_notification_key, last_delivery_receipt FROM private_monitor_incidents")).rows[0])
      .toEqual({ last_notification_key: null, last_delivery_receipt: null });
  });
  test("scheduled reminder preserves the last receipt until acknowledgment", async () => {
    const opening = await openReceiptNotification();
    await deliverPrivateMonitoringNotification(pool, opening, {
      recipient: "operator@example.test", publicOrigin: "https://postil.dev",
      transport: receiptTransport, now: NOW,
    });
    const accepted = (await getPrivateMonitoringDashboard(pool)).incidents[0]!;
    const reminderAt = new Date(NOW.getTime() + 6 * 60 * 60 * 1_000);
    expect(await acquirePrivateMonitorLease(pool, "monitor-b", reminderAt)).toBe(true);
    const pass = await startPrivateMonitoringPass(pool, "monitor-b", reminderAt, reminderAt);
    await finishPrivateMonitoringPass(pool, pass!, [{ key: "public-site", group: "availability",
      severity: "critical", healthy: false, summary: "Public site responds", detail: "Probe failed." }], reminderAt);
    const pending = (await getPrivateMonitoringDashboard(pool)).incidents[0]!;
    expect(pending.lastNotifiedAt).toEqual(accepted.lastNotifiedAt);
    expect(pending.lastDeliveryReceipt).toEqual(accepted.lastDeliveryReceipt);
    const reminders = await claimPrivateMonitoringNotifications(pool, "monitor-b", reminderAt);
    expect(reminders).toHaveLength(1);
    expect(reminders[0]!.kind).toBe("reminder");
    expect(reminders[0]!.notificationKey).not.toBe(opening.notificationKey);
    await expect(deliverPrivateMonitoringNotification(pool, reminders[0]!, {
      recipient: "operator@example.test", publicOrigin: "https://postil.dev", now: reminderAt,
      transport: { async send() { throw new Error("delivery unavailable"); } },
    })).rejects.toThrow("delivery unavailable");
    expect((await getPrivateMonitoringDashboard(pool)).incidents[0]!.lastDeliveryReceipt)
      .toEqual(accepted.lastDeliveryReceipt);
    const retryAt = new Date(reminderAt.getTime() + 31_000);
    const retry = await claimPrivateMonitoringNotifications(pool, "monitor-b", retryAt);
    expect(retry).toHaveLength(1);
    await deliverPrivateMonitoringNotification(pool, retry[0]!, {
      recipient: "operator@example.test", publicOrigin: "https://postil.dev",
      transport: receiptTransport, now: retryAt,
    });
    expect((await getPrivateMonitoringDashboard(pool)).incidents[0]!.lastDeliveryReceipt)
      .toMatchObject({ notificationKey: reminders[0]!.notificationKey, acceptedAt: retryAt.toISOString() });
  });

  test("pending-key-only acknowledgment clears provenance without erasing it during scheduling", async () => {
    const opening = await openReceiptNotification();
    await deliverPrivateMonitoringNotification(pool, opening, {
      recipient: "operator@example.test", publicOrigin: "https://postil.dev",
      transport: receiptTransport, now: NOW,
    });
    const accepted = (await getPrivateMonitoringDashboard(pool)).incidents[0]!;
    await pool.query(`UPDATE private_monitor_incidents SET pending_notification_key='next-reminder',
      pending_notification_kind='reminder' WHERE key='public-site'`);
    expect((await getPrivateMonitoringDashboard(pool)).incidents[0]!.lastDeliveryReceipt)
      .toEqual(accepted.lastDeliveryReceipt);
    await pool.query(`UPDATE private_monitor_incidents SET pending_notification_key=NULL,
      pending_notification_kind=NULL WHERE key='public-site'`);
    const acknowledged = (await getPrivateMonitoringDashboard(pool)).incidents[0]!;
    expect(acknowledged.lastNotifiedAt).toEqual(NOW);
    expect(acknowledged.lastDeliveryReceipt).toBeNull();
  });

  test("receipt write failure rolls back acknowledgment and leaves notification retryable", async () => {
    const notification = await openReceiptNotification();
    const client = await pool.connect();
    const query = client.query.bind(client);
    const wrapped = { query: async (...args: unknown[]) => {
      if (String(args[0]).includes("SET last_notification_key = $2")) throw new Error("receipt storage unavailable");
      return (query as (...args: unknown[]) => Promise<unknown>)(...args);
    }, release: () => client.release() };
    const failingPool = { connect: async () => wrapped, query: pool.query.bind(pool) } as unknown as Pool;
    await expect(deliverPrivateMonitoringNotification(failingPool, notification, {
      recipient: "operator@example.test", publicOrigin: "https://postil.dev", transport: receiptTransport, now: NOW,
    })).rejects.toThrow("receipt storage unavailable");
    const row = (await pool.query("SELECT last_notified_at, last_delivery_receipt, pending_notification_key, notification_lease_owner FROM private_monitor_incidents")).rows[0];
    expect(row).toEqual({ last_notified_at: null, last_delivery_receipt: null,
      pending_notification_key: notification.notificationKey, notification_lease_owner: null });
    expect(await claimPrivateMonitoringNotifications(pool, "monitor-b", new Date(NOW.getTime()+31_000))).toHaveLength(1);
  });
  test("both transports failing retains retry without a successful receipt", async () => {
    const notification = await openReceiptNotification();
    const primary = ilertEventTransport(crypto.randomUUID(), (async () => new Response("rejected", { status: 402 })) as unknown as typeof fetch);
    const transport = withFallbackTransport(primary, { async send() { throw new Error("email unavailable"); } }, () => undefined);
    await expect(deliverPrivateMonitoringNotification(pool, notification, {
      recipient: "operator@example.test", publicOrigin: "https://postil.dev", transport, now: NOW,
    })).rejects.toThrow("fallback delivery failed");
    expect((await getPrivateMonitoringDashboard(pool)).incidents[0]!.lastDeliveryReceipt).toBeNull();
    expect(await claimPrivateMonitoringNotifications(pool, "monitor-b", new Date(NOW.getTime()+31_000))).toHaveLength(1);
  });
  test("unknown or unexpected transport fields cannot enter the receipt", async () => {
    const notification = await openReceiptNotification();
    await deliverPrivateMonitoringNotification(pool, notification, {
      recipient: "operator@example.test", publicOrigin: "https://postil.dev", now: NOW,
      transport: { async send() { return { messageId: null, delivery: {
        transport: "email", fallbackUsed: false, primaryOutcome: "accepted", primaryHttpStatus: null,
        body: crypto.randomUUID(),
      } }; } },
    });
    expect((await getPrivateMonitoringDashboard(pool)).incidents[0]!.lastDeliveryReceipt).toBeNull();
    expect((await getPrivateMonitoringDashboard(pool)).incidents[0]!.lastNotifiedAt).toEqual(NOW);
  });

  test("allows one monitor owner and one pass per schedule bucket", async () => {
    const acquired = await Promise.all([
      acquirePrivateMonitorLease(pool, "monitor-a", NOW),
      acquirePrivateMonitorLease(pool, "monitor-b", NOW),
    ]);
    expect(acquired.filter(Boolean)).toHaveLength(1);

    const [first, duplicate] = await Promise.all([
      startPrivateMonitoringPass(pool, "monitor-a", BUCKET, NOW),
      startPrivateMonitoringPass(pool, "monitor-b", BUCKET, NOW),
    ]);
    expect([first, duplicate].filter(Boolean)).toHaveLength(1);
  });

  test("retains a key-cap incident and sends it only through private operator delivery", async () => {
    const keyNames = {
      development: "development-fixture",
      production: "production-fixture",
      emergency: "emergency-fixture",
    };
    const metadata = (name: string, remaining = 20) => ({
      name,
      disabled: false,
      limit: 30,
      limit_remaining: remaining,
      limit_reset: "daily",
      usage: name === keyNames.emergency ? 0 : 10,
      usage_daily: name === keyNames.emergency ? 0 : 10,
      usage_weekly: name === keyNames.emergency ? 0 : 10,
      usage_monthly: name === keyNames.emergency ? 0 : 10,
      byok_usage: 0,
      byok_usage_daily: 0,
      byok_usage_weekly: 0,
      byok_usage_monthly: 0,
      hash: "must-not-be-retained",
    });
    const checks = await runOpenRouterCapMonitoringChecks({
      managementKey: "must-not-be-retained",
      keyNames,
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        return url.pathname === "/api/v1/keys"
          ? Response.json({
              data: [
                metadata(keyNames.development, 0.5),
                metadata(keyNames.production),
                metadata(keyNames.emergency),
              ],
            })
          : Response.json({ data: { total_credits: 100, total_usage: 10 } });
      },
    });
    expect(await acquirePrivateMonitorLease(pool, "monitor-a", NOW)).toBe(true);
    const pass = await startPrivateMonitoringPass(pool, "monitor-a", BUCKET, NOW);
    await finishPrivateMonitoringPass(pool, pass!, checks, NOW);

    const notifications = await claimPrivateMonitoringNotifications(
      pool,
      "monitor-a",
      NOW,
    );
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      incidentKey: "openrouter-development-daily-cap",
      capability: "provider",
      severity: "critical",
      kind: "opened",
    });
    const sent: OperatorNotification[] = [];
    await deliverPrivateMonitoringNotification(pool, notifications[0]!, {
      recipient: "operator@example.test",
      publicOrigin: "https://postil.dev",
      transport: {
        async send(notification) {
          sent.push(notification);
          return { messageId: "private-openrouter-alert" };
        },
      },
      now: NOW,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.content.action?.url).toBe(
      "https://postil.dev/operator#monitoring",
    );
    expect(JSON.stringify(sent)).not.toContain("must-not-be-retained");

    const dashboard = await getPrivateMonitoringDashboard(pool);
    expect(dashboard.incidents).toContainEqual(
      expect.objectContaining({
        key: "openrouter-development-daily-cap",
        state: "open",
        notificationAttempts: 0,
      }),
    );
  });

  test("retains one private auth incident when OpenRouter rejects configured monitoring", async () => {
    const checks = await runOpenRouterCapMonitoringChecks({
      managementKey: "rejected-management-fixture",
      keyNames: {
        development: "development-fixture",
        production: "production-fixture",
        emergency: "emergency-fixture",
      },
      fetchImpl: async () =>
        new Response("untrusted-provider-body", { status: 401 }),
    });
    expect(checks).toHaveLength(1);
    expect(await acquirePrivateMonitorLease(pool, "monitor-a", NOW)).toBe(true);
    const pass = await startPrivateMonitoringPass(pool, "monitor-a", BUCKET, NOW);
    await finishPrivateMonitoringPass(pool, pass!, checks, NOW);

    const notifications = await claimPrivateMonitoringNotifications(
      pool,
      "monitor-a",
      NOW,
    );
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      incidentKey: "openrouter-monitoring-configuration",
      kind: "opened",
      capability: "provider",
    });
    const dashboard = await getPrivateMonitoringDashboard(pool);
    expect(dashboard.incidents).toContainEqual(
      expect.objectContaining({
        key: "openrouter-monitoring-configuration",
        state: "open",
        detail: "OpenRouter management credential was rejected with HTTP 401.",
      }),
    );
    expect(JSON.stringify(dashboard)).not.toContain("rejected-management-fixture");
    expect(JSON.stringify(dashboard)).not.toContain("untrusted-provider-body");
  });

  test("terminalizes stale passes and prunes completed run history", async () => {
    await pool.query(
      `INSERT INTO private_monitor_runs
         (scheduled_for, owner, status, check_count, failure_count, started_at, finished_at)
       VALUES
         ($1, 'stale-owner', 'running', 0, 0, $1, NULL),
         ($2, 'old-owner', 'completed', 1, 0, $2, $2)`,
      [
        new Date(NOW.getTime() - 31 * 60_000),
        new Date(NOW.getTime() - 31 * 24 * 60 * 60_000),
      ],
    );
    expect(await acquirePrivateMonitorLease(pool, "monitor-a", NOW)).toBe(true);
    const pass = await startPrivateMonitoringPass(pool, "monitor-a", BUCKET, NOW);
    expect(pass).not.toBeNull();

    const rows = await pool.query<{
      owner: string;
      status: string;
      check_count: number;
      failure_count: number;
      error: string | null;
    }>(
      `SELECT owner, status, check_count, failure_count, error
         FROM private_monitor_runs ORDER BY id`,
    );
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows[0]).toMatchObject({
      owner: "stale-owner",
      status: "failed",
      check_count: 1,
      failure_count: 1,
      error: "Monitor process stopped before pass completion.",
    });
    expect(rows.rows[1]).toMatchObject({ owner: "monitor-a", status: "running" });
  });

  test("rejects results from a monitor that lost its lease", async () => {
    expect(await acquirePrivateMonitorLease(pool, "monitor-a", NOW, 30_000)).toBe(
      true,
    );
    const pass = await startPrivateMonitoringPass(pool, "monitor-a", BUCKET, NOW);
    expect(pass).not.toBeNull();
    const takeoverAt = new Date(NOW.getTime() + 31_000);
    expect(await acquirePrivateMonitorLease(pool, "monitor-b", takeoverAt)).toBe(true);

    await expect(
      finishPrivateMonitoringPass(
        pool,
        pass!,
        [
          {
            key: "worker-heartbeat",
            group: "fleet",
            severity: "critical",
            healthy: true,
            summary: "Review worker heartbeat is fresh",
            detail: "Worker heartbeat is fresh.",
          },
        ],
        takeoverAt,
      ),
    ).rejects.toThrow("private monitor lease was lost");
    const incidents = await pool.query("SELECT key FROM private_monitor_incidents");
    expect(incidents.rows).toHaveLength(0);
  });

  test("deduplicates incident delivery and records resolution", async () => {
    const organization = await pool.query<{ id: string }>(
      `INSERT INTO organizations (slug, name)
       VALUES ('monitor-customer', 'Monitor Customer')
       RETURNING id`,
    );
    const orgId = Number(organization.rows[0]!.id);
    expect(await acquirePrivateMonitorLease(pool, "monitor-a", NOW)).toBe(true);
    const firstPass = await startPrivateMonitoringPass(pool, "monitor-a", BUCKET, NOW);
    expect(firstPass).not.toBeNull();
    const failure: PrivateMonitoringCheck = {
      key: "worker-heartbeat",
      group: "fleet",
      severity: "critical",
      healthy: false,
      summary: "Review worker heartbeat is fresh",
      detail: "No worker heartbeat has been recorded.",
    };
    await finishPrivateMonitoringPass(pool, firstPass!, [failure], NOW);
    expect((await customerServiceNotifications(pool, orgId)).map((row) => row.idempotency_key))
      .toEqual([
        "service-disruption:worker-heartbeat:2026-07-19T12:00:00.000Z",
      ]);

    const [firstClaim, duplicateClaim] = await Promise.all([
      claimPrivateMonitoringNotifications(pool, "monitor-a", NOW),
      claimPrivateMonitoringNotifications(pool, "monitor-b", NOW),
    ]);
    expect([...firstClaim, ...duplicateClaim]).toHaveLength(1);
    const notification = [...firstClaim, ...duplicateClaim][0]!;
    const sent: OperatorNotification[] = [];
    const transport: OperatorNotificationTransport = {
      async send(message) {
        sent.push(message);
        return { messageId: "private-message-1" };
      },
    };
    await deliverPrivateMonitoringNotification(pool, notification, {
      recipient: "operator@example.test",
      publicOrigin: "https://postil.dev",
      transport,
      now: NOW,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.content.action?.url).toBe(
      "https://postil.dev/operator#monitoring",
    );
    expect(sent[0]?.content.title).toBe("Review worker heartbeat is stale");
    expect(sent[0]?.content.details).toContainEqual({
      label: "Affected capability",
      value: "Review worker fleet",
    });
    expect(sent[0]?.content.details).toContainEqual({
      label: "First observed",
      value: "2026-07-19 12:00:00 UTC",
    });
    expect(sent[0]?.content.details).toContainEqual({
      label: "Recommended action",
      value: "Inspect the worker process and heartbeat before restarting or replacing a machine.",
    });

    const resolvedAt = new Date(NOW.getTime() + 5 * 60_000);
    expect(await acquirePrivateMonitorLease(pool, "monitor-a", resolvedAt)).toBe(true);
    const secondPass = await startPrivateMonitoringPass(
      pool,
      "monitor-a",
      new Date(BUCKET.getTime() + 5 * 60_000),
      resolvedAt,
    );
    await finishPrivateMonitoringPass(
      pool,
      secondPass!,
      [{ ...failure, healthy: true, detail: "12 seconds since the worker heartbeat; threshold 180." }],
      resolvedAt,
    );
    expect((await customerServiceNotifications(pool, orgId)).map((row) => row.idempotency_key))
      .toEqual([
        "service-disruption:worker-heartbeat:2026-07-19T12:00:00.000Z",
        "service-recovery:worker-heartbeat:2026-07-19T12:00:00.000Z",
      ]);
    const resolution = await claimPrivateMonitoringNotifications(
      pool,
      "monitor-a",
      resolvedAt,
    );
    expect(resolution).toHaveLength(1);
    expect(resolution[0]?.kind).toBe("resolved");
    expect(resolution[0]?.summary).toBe("Review worker fleet recovered");
    await deliverPrivateMonitoringNotification(pool, resolution[0]!, {
      recipient: "operator@example.test",
      publicOrigin: "https://postil.dev",
      transport,
      now: resolvedAt,
    });
    expect(sent[1]?.subject).toBe(
      "[critical] Postil monitor: Review worker fleet recovered",
    );
    expect(sent[1]?.content.title).toBe("Review worker fleet recovered");
    expect(sent[1]?.content.preheader).toBe(
      "Review worker fleet recovered. The incident is resolved.",
    );
    expect(sent[1]?.content.details).toContainEqual({
      label: "Recommended action",
      value: "No action is required. Open private monitoring for retained evidence.",
    });

    const dashboard = await getPrivateMonitoringDashboard(pool);
    expect(dashboard.incidents[0]).toMatchObject({
      key: "worker-heartbeat",
      summary: "Review worker heartbeat is stale",
      state: "resolved",
      occurrenceCount: 1,
    });
    expect(dashboard.runs).toHaveLength(2);

    const reopenedAt = new Date(resolvedAt.getTime() + 5 * 60_000);
    expect(await acquirePrivateMonitorLease(pool, "monitor-a", reopenedAt)).toBe(true);
    const thirdPass = await startPrivateMonitoringPass(
      pool,
      "monitor-a",
      new Date(BUCKET.getTime() + 10 * 60_000),
      reopenedAt,
    );
    await finishPrivateMonitoringPass(pool, thirdPass!, [failure], reopenedAt);
    expect(await customerServiceNotifications(pool, orgId)).toEqual([
      {
        idempotency_key: "service-disruption:worker-heartbeat:2026-07-19T12:00:00.000Z",
        category: "service",
        visibility: "members",
      },
      {
        idempotency_key: "service-recovery:worker-heartbeat:2026-07-19T12:00:00.000Z",
        category: "service",
        visibility: "members",
      },
      {
        idempotency_key: "service-disruption:worker-heartbeat:2026-07-19T12:10:00.000Z",
        category: "service",
        visibility: "members",
      },
    ]);
    const reopened = await pool.query<{
      state: string;
      pending_notification_kind: string | null;
      last_notified_at: Date | null;
    }>(
      `SELECT state, pending_notification_kind, last_notified_at
         FROM private_monitor_incidents
        WHERE key = 'worker-heartbeat'`,
    );
    expect(reopened.rows[0]).toMatchObject({
      state: "open",
      pending_notification_kind: "opened",
      last_notified_at: null,
    });
  });

  test("does not resolve an incident while its opening notification is in flight", async () => {
    const failure: PrivateMonitoringCheck = {
      key: "public-site",
      group: "availability",
      severity: "critical",
      healthy: false,
      summary: "Public site responds",
      detail: "The public probe failed.",
    };
    expect(await acquirePrivateMonitorLease(pool, "monitor-a", NOW)).toBe(true);
    const openingPass = await startPrivateMonitoringPass(pool, "monitor-a", BUCKET, NOW);
    await finishPrivateMonitoringPass(pool, openingPass!, [failure], NOW);
    const [opening] = await claimPrivateMonitoringNotifications(
      pool,
      "monitor-a",
      NOW,
    );
    expect(opening).toBeDefined();

    const overlapAt = new Date(NOW.getTime() + 30_000);
    expect(await acquirePrivateMonitorLease(pool, "monitor-a", overlapAt)).toBe(true);
    const overlapPass = await startPrivateMonitoringPass(
      pool,
      "monitor-a",
      new Date(BUCKET.getTime() + 1_000),
      overlapAt,
    );
    await finishPrivateMonitoringPass(
      pool,
      overlapPass!,
      [{ ...failure, healthy: true, detail: "The public probe succeeded." }],
      overlapAt,
    );
    const duringDelivery = await pool.query<{ state: string }>(
      "SELECT state FROM private_monitor_incidents WHERE key = 'public-site'",
    );
    expect(duringDelivery.rows[0]?.state).toBe("open");

    await deliverPrivateMonitoringNotification(pool, opening!, {
      recipient: "operator@example.test",
      publicOrigin: "https://postil.dev",
      transport: {
        async send() {
          return { messageId: "opened-in-flight" };
        },
      },
      now: overlapAt,
    });
    const resolvedAt = new Date(NOW.getTime() + 5 * 60_000);
    expect(await acquirePrivateMonitorLease(pool, "monitor-a", resolvedAt)).toBe(true);
    const resolutionPass = await startPrivateMonitoringPass(
      pool,
      "monitor-a",
      new Date(BUCKET.getTime() + 5 * 60_000),
      resolvedAt,
    );
    await finishPrivateMonitoringPass(
      pool,
      resolutionPass!,
      [{ ...failure, healthy: true, detail: "The public probe succeeded." }],
      resolvedAt,
    );
    const resolution = await claimPrivateMonitoringNotifications(
      pool,
      "monitor-a",
      resolvedAt,
    );
    expect(resolution[0]?.kind).toBe("resolved");
  });

  test("queues resolution when an opening delivery succeeds after its lease expires", async () => {
    const failure: PrivateMonitoringCheck = {
      key: "public-site",
      group: "availability",
      severity: "critical",
      healthy: false,
      summary: "Public site responds",
      detail: "The public probe failed.",
    };
    expect(await acquirePrivateMonitorLease(pool, "monitor-a", NOW)).toBe(true);
    const openingPass = await startPrivateMonitoringPass(pool, "monitor-a", BUCKET, NOW);
    await finishPrivateMonitoringPass(pool, openingPass!, [failure], NOW);
    const [opening] = await claimPrivateMonitoringNotifications(
      pool,
      "monitor-a",
      NOW,
    );
    expect(opening).toBeDefined();

    const afterNotificationLease = new Date(NOW.getTime() + 61_000);
    expect(
      await acquirePrivateMonitorLease(pool, "monitor-a", afterNotificationLease),
    ).toBe(true);
    const healthyPass = await startPrivateMonitoringPass(
      pool,
      "monitor-a",
      new Date(BUCKET.getTime() + 1_000),
      afterNotificationLease,
    );
    await finishPrivateMonitoringPass(
      pool,
      healthyPass!,
      [{ ...failure, healthy: true, detail: "The public probe succeeded." }],
      afterNotificationLease,
    );

    const lateDeliveryAt = new Date(afterNotificationLease.getTime() + 1_000);
    await deliverPrivateMonitoringNotification(pool, opening!, {
      recipient: "operator@example.test",
      publicOrigin: "https://postil.dev",
      transport: {
        async send() {
          return { messageId: "late-opening", delivery: { transport: "ilert", fallbackUsed: false, primaryOutcome: "accepted", primaryHttpStatus: 202 } };
        },
      },
      now: lateDeliveryAt,
    });
    const resolution = await claimPrivateMonitoringNotifications(
      pool,
      "monitor-a",
      lateDeliveryAt,
    );
    expect(resolution[0]?.kind).toBe("resolved");
    const receipt = (await getPrivateMonitoringDashboard(pool)).incidents[0]!.lastDeliveryReceipt;
    expect(receipt).toMatchObject({ notificationKey: opening!.notificationKey, acceptedAt: lateDeliveryAt.toISOString(), transport: "ilert" });
    expect(receipt?.notificationKey).not.toBe(resolution[0]?.notificationKey);
  });

  test("bounds each notification retry epoch and rearms after cooldown", async () => {
    expect(await acquirePrivateMonitorLease(pool, "monitor-a", NOW)).toBe(true);
    const pass = await startPrivateMonitoringPass(pool, "monitor-a", BUCKET, NOW);
    await finishPrivateMonitoringPass(
      pool,
      pass!,
      [
        {
          key: "public-site",
          group: "availability",
          severity: "critical",
          healthy: false,
          summary: "Public site responds",
          detail: "The public probe failed.",
        },
      ],
      NOW,
    );
    const transport: OperatorNotificationTransport = {
      async send() {
        throw new Error("simulated transport failure");
      },
    };
    let availableAt = NOW;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const claimed = await claimPrivateMonitoringNotifications(
        pool,
        `monitor-${attempt}`,
        availableAt,
      );
      expect(claimed).toHaveLength(1);
      expect(claimed[0]?.attempt).toBe(attempt);
      await expect(
        deliverPrivateMonitoringNotification(pool, claimed[0]!, {
          recipient: "operator@example.test",
          publicOrigin: "https://postil.dev",
          transport,
          now: availableAt,
        }),
      ).rejects.toThrow("simulated transport failure");
      const row = await pool.query<{
        notification_attempts: number;
        notification_available_at: Date;
        notification_lease_owner: string | null;
      }>(
        `SELECT notification_attempts, notification_available_at,
                notification_lease_owner
           FROM private_monitor_incidents
          WHERE key = 'public-site'`,
      );
      expect(row.rows[0]?.notification_attempts).toBe(attempt);
      expect(row.rows[0]?.notification_lease_owner).toBeNull();
      availableAt = row.rows[0]!.notification_available_at;
    }
    expect(
      await claimPrivateMonitoringNotifications(
        pool,
        "monitor-before-cooldown",
        new Date(availableAt.getTime() - 1),
      ),
    ).toHaveLength(0);
    const rearmed = await claimPrivateMonitoringNotifications(
      pool,
      "monitor-next-epoch",
      availableAt,
    );
    expect(rearmed).toHaveLength(1);
    expect(rearmed[0]?.attempt).toBe(1);
  });

  test("ignores old terminal jobs while keeping unresolved records open", async () => {
    await pool.query(
      `INSERT INTO jobs (kind, payload, status, run_after)
       VALUES ('check-run-cleanup', '{}'::jsonb, 'failed', now() - interval '31 minutes')`,
    );
    await pool.query(
      `INSERT INTO operator_alert_deliveries
         (event_key, event, status, created_at, updated_at)
       VALUES ('monitor-test-alert', 'trial_started', 'failed',
               now() - interval '31 minutes', now() - interval '31 minutes')`,
    );
    const organization = await pool.query<{ id: string }>(
      `INSERT INTO organizations (slug, name)
       VALUES ('monitor-test', 'Monitor Test') RETURNING id`,
    );
    await pool.query(
      `INSERT INTO billing_author_settlements
         (org_id, provider_subscription_id, period_starts_at, period_ends_at,
          active_author_count, unit_amount_cents, total_amount_cents, status,
          created_at, updated_at)
       VALUES ($1, 'sub_monitor_test', now() - interval '2 months',
               now() - interval '1 month', 1, 600, 600, 'failed',
               now() - interval '31 minutes', now() - interval '31 minutes')`,
      [organization.rows[0]!.id],
    );

    const operationalChecks = (await runDatabaseMonitoringChecks(pool)).filter(
      (check) =>
        [
          "check-run-cleanup",
          "operator-email-failures",
          "billing-settlement-failures",
        ].includes(check.key),
    );
    expect(
      operationalChecks.find((check) => check.key === "check-run-cleanup")
        ?.healthy,
    ).toBe(true);
    expect(
      operationalChecks
        .filter((check) => check.key !== "check-run-cleanup")
        .every((check) => !check.healthy),
    ).toBe(true);

    await pool.query(
      `UPDATE jobs SET status = 'done'
        WHERE kind = 'check-run-cleanup' AND status = 'failed'`,
    );
    await pool.query(
      `UPDATE operator_alert_deliveries SET status = 'delivered', updated_at = now()
        WHERE event_key = 'monitor-test-alert'`,
    );
    await pool.query(
      `UPDATE billing_author_settlements SET status = 'no_charge', updated_at = now()
        WHERE provider_subscription_id = 'sub_monitor_test'`,
    );
    const repairedChecks = (await runDatabaseMonitoringChecks(pool)).filter(
      (check) => operationalChecks.some((candidate) => candidate.key === check.key),
    );
    expect(repairedChecks.every((check) => check.healthy)).toBe(true);
  });

  test("measures queued work from its due time and ignores future jobs", async () => {
    const future = await pool.query<{ id: number }>(
      `INSERT INTO jobs (kind, payload, status, created_at, run_after)
       VALUES ('check-run-cleanup', '{}'::jsonb, 'queued',
               now() - interval '2 hours', now() + interval '1 hour')
       RETURNING id`,
    );
    try {
      const futureCheck = (await runDatabaseMonitoringChecks(pool)).find(
        (check) => check.key === "queued-job-age",
      );
      expect(futureCheck).toMatchObject({ healthy: true });
      expect(futureCheck?.detail).toStartWith("0 seconds observed");

      await pool.query(
        `UPDATE jobs SET run_after = now() - interval '31 minutes'
          WHERE id = $1`,
        [future.rows[0]!.id],
      );
      const overdueCheck = (await runDatabaseMonitoringChecks(pool)).find(
        (check) => check.key === "queued-job-age",
      );
      expect(overdueCheck).toMatchObject({ healthy: false });
      expect(overdueCheck?.detail).not.toContain("7,200");
    } finally {
      await pool.query("DELETE FROM jobs WHERE id = $1", [future.rows[0]!.id]);
    }
  });

  test("pages immediately for a failed cleanup job in both queue checks", async () => {
    const job = await pool.query<{ id: number }>(
      `INSERT INTO jobs (kind, payload, status, run_after)
       VALUES ('check-run-cleanup', '{}'::jsonb, 'failed', now())
       RETURNING id`,
    );
    try {
      const checks = await runDatabaseMonitoringChecks(pool);
      expect(checks.find((check) => check.key === "check-run-cleanup")).toMatchObject({
        healthy: false,
      });
      expect(checks.find((check) => check.key === "failed-jobs")).toMatchObject({
        healthy: false,
      });
    } finally {
      await pool.query("DELETE FROM jobs WHERE id = $1", [job.rows[0]!.id]);
    }
  });

  test("bounds terminal webhook and billing history to recent events", async () => {
    const user = await pool.query<{ id: string }>(
      `INSERT INTO users (github_id, login)
       VALUES (990001, 'monitor-history-user') RETURNING id`,
    );
    const organization = await pool.query<{ id: string }>(
      `INSERT INTO organizations (slug, name)
       VALUES ('monitor-history', 'Monitor History') RETURNING id`,
    );
    const userId = user.rows[0]!.id;
    const orgId = organization.rows[0]!.id;
    try {
      await pool.query(
        `INSERT INTO billing_provider_events
           (event_id, event_type, occurred_at, outcome)
         VALUES
           ('monitor-old-unmatched', 'transaction.completed',
            now() - interval '25 hours', 'unmatched'),
           ('monitor-recent-unmatched', 'transaction.completed',
            now(), 'unmatched')`,
      );
      await pool.query(
        `INSERT INTO billing_checkout_transactions
           (org_id, requested_by_user_id, status, expires_at, created_at, updated_at)
         VALUES
           ($1, $2, 'failed', now() - interval '25 hours',
            now() - interval '25 hours', now() - interval '25 hours'),
           ($1, $2, 'failed', now() + interval '1 hour', now(), now())`,
        [orgId, userId],
      );
      await pool.query(
        `INSERT INTO github_webhook_delivery_recoveries
           (delivery_id, delivery_guid, delivered_at, event, redelivery,
            outcome, request_state, updated_at)
         VALUES
           ('monitor-old-terminal', 'monitor-old-guid',
            now() - interval '31 minutes', 'pull_request', false,
            'failure', 'terminal', now() - interval '31 minutes'),
           ('monitor-recent-terminal', 'monitor-recent-guid', now(),
            'pull_request', false, 'failure', 'terminal', now())`,
      );

      const recentChecks = await runDatabaseMonitoringChecks(pool);
      for (const key of [
        "billing-unmatched-events",
        "billing-checkout-failures",
        "webhook-recovery-terminal",
      ]) {
        expect(recentChecks.find((check) => check.key === key)).toMatchObject({
          healthy: false,
        });
      }

      await pool.query(
        `DELETE FROM billing_provider_events
          WHERE event_id = 'monitor-recent-unmatched'`,
      );
      await pool.query(
        `DELETE FROM billing_checkout_transactions
          WHERE updated_at >= now() - interval '1 hour'`,
      );
      await pool.query(
        `DELETE FROM github_webhook_delivery_recoveries
          WHERE delivery_id = 'monitor-recent-terminal'`,
      );
      const oldChecks = await runDatabaseMonitoringChecks(pool);
      for (const key of [
        "billing-unmatched-events",
        "billing-checkout-failures",
        "webhook-recovery-terminal",
      ]) {
        expect(oldChecks.find((check) => check.key === key)).toMatchObject({
          healthy: true,
        });
      }
    } finally {
      await pool.query(
        `DELETE FROM github_webhook_delivery_recoveries
          WHERE delivery_id LIKE 'monitor-%'`,
      );
      await pool.query(
        `DELETE FROM billing_provider_events
          WHERE event_id LIKE 'monitor-%'`,
      );
      await pool.query(
        "DELETE FROM billing_checkout_transactions WHERE org_id = $1",
        [orgId],
      );
      await pool.query("DELETE FROM organizations WHERE id = $1", [orgId]);
      await pool.query("DELETE FROM users WHERE id = $1", [userId]);
    }
  });

  test("requires a delivered operator alert for every trial grant", async () => {
    const githubActorId = 998877;
    const githubOrgId = 556677;
    const otherGithubOrgId = 112233;
    const wrongOrgEventKey = `trial-started:${githubOrgId}`;
    const targetEventKey = "monitor-trial-started-target";
    const organization = await pool.query<{ id: string }>(
      `INSERT INTO organizations (slug, name, github_org_id)
       VALUES ('monitor-trial-alert', 'Monitor Trial Alert', $1) RETURNING id`,
      [githubOrgId],
    );
    const orgId = organization.rows[0]!.id;
    const otherOrganization = await pool.query<{ id: string }>(
      `INSERT INTO organizations (slug, name, github_org_id)
       VALUES ('monitor-other-trial-alert', 'Monitor Other Trial Alert', $1)
       RETURNING id`,
      [otherGithubOrgId],
    );
    const otherOrgId = otherOrganization.rows[0]!.id;
    try {
      await pool.query(
        `INSERT INTO organization_entitlements
           (org_id, subscription_mode, status, trial_ends_at, updated_by)
         VALUES ($1, 'byok', 'trialing', now() + interval '30 days', 'test')`,
        [orgId],
      );
      await pool.query(
        `INSERT INTO self_service_trial_grants
           (org_id, initiated_by_github_id, requested_mode, granted_mode)
         VALUES ($1, $2, 'byok', 'byok')`,
        [orgId, githubActorId],
      );
      await pool.query(
        `INSERT INTO operator_alert_deliveries
           (event_key, event, org_id, status, created_at, updated_at)
         VALUES ($1, 'trial_started', $2, 'delivered',
                 now() - interval '2 days', now() - interval '2 days'),
                ($3, 'trial_started', $4, 'failed',
                 now() - interval '2 days', now() - interval '2 days')`,
        [wrongOrgEventKey, otherOrgId, targetEventKey, orgId],
      );

      const failed = (await runDatabaseMonitoringChecks(pool)).find(
        (check) => check.key === "trial-alert-gaps",
      );
      expect(failed?.healthy).toBe(false);
      expect(failed?.detail).toContain("1");

      await pool.query(
        `UPDATE operator_alert_deliveries
            SET status = 'delivered', delivered_at = now(), updated_at = now()
          WHERE event_key = $1`,
        [targetEventKey],
      );
      const delivered = (await runDatabaseMonitoringChecks(pool)).find(
        (check) => check.key === "trial-alert-gaps",
      );
      expect(delivered?.healthy).toBe(true);
    } finally {
      await pool.query(
        "DELETE FROM operator_alert_deliveries WHERE event_key = ANY($1::text[])",
        [[wrongOrgEventKey, targetEventKey]],
      );
      await pool.query(
        "DELETE FROM self_service_trial_grants WHERE org_id = $1",
        [orgId],
      );
      await pool.query("DELETE FROM organizations WHERE id = $1", [orgId]);
      await pool.query("DELETE FROM organizations WHERE id = $1", [otherOrgId]);
    }
  });

  test("uses the configured heartbeat threshold", async () => {
    await recordServiceHeartbeat(pool, "worker", "worker-threshold");
    await pool.query(
      `UPDATE service_heartbeats
          SET observed_at = now() - interval '5 minutes'
        WHERE component = 'worker'`,
    );
    const defaultCheck = (await runDatabaseMonitoringChecks(pool)).find(
      (check) => check.key === "worker-heartbeat",
    );
    const relaxedCheck = (
      await runDatabaseMonitoringChecks(pool, {
        workerHeartbeatMaxAgeSeconds: 600,
      })
    ).find((check) => check.key === "worker-heartbeat");
    expect(defaultCheck?.healthy).toBe(false);
    expect(relaxedCheck?.healthy).toBe(true);
  });

  test("persists the external heartbeat delivery component", async () => {
    await recordServiceHeartbeat(
      pool,
      "monitor-heartbeat-delivery",
      "monitor-delivery-a",
      NOW,
    );
    const result = await pool.query<{
      instance_id: string;
      observed_at: Date;
    }>(
      `SELECT instance_id, observed_at
         FROM service_heartbeats
        WHERE component = 'monitor-heartbeat-delivery'`,
    );

    expect(result.rows).toEqual([
      { instance_id: "monitor-delivery-a", observed_at: NOW },
    ]);
  });

  test("reports healthy queue and signup state from a fresh database", async () => {
    await recordServiceHeartbeat(pool, "worker", "worker-a", new Date());
    const checks = await runDatabaseMonitoringChecks(pool);
    const heartbeat = checks.find((check) => check.key === "worker-heartbeat");
    expect(heartbeat?.healthy).toBe(true);
    expect(
      checks
        .filter((check) => check.key !== "webhook-recovery-scan")
        .every((check) => check.healthy),
    ).toBe(true);
  });

  test("reports a missing webhook recovery cursor without aborting the pass", async () => {
    await pool.query(
      `INSERT INTO installations
         (github_installation_id, account_login, account_type, suspended)
       VALUES (900034, 'monitor-test', 'Organization', false)`,
    );
    try {
      const checks = await runDatabaseMonitoringChecks(pool);
      expect(checks.find((check) => check.key === "webhook-recovery-scan")).toMatchObject({
        healthy: false,
        severity: "warning",
      });
    } finally {
      await pool.query(
        "DELETE FROM installations WHERE github_installation_id = 900034",
      );
    }
  });

  test("reports bounded webhook recovery failure evidence", async () => {
    await pool.query(
      `INSERT INTO installations
         (github_installation_id, account_login, account_type, suspended)
       VALUES (900035, 'monitor-evidence', 'Organization', false)`,
    );
    await pool.query(
      `INSERT INTO github_webhook_redelivery_state
         (id, last_page_at, last_error_category)
       VALUES (1, now() - interval '3 hours', 'invalid_response')`,
    );
    try {
      const check = (await runDatabaseMonitoringChecks(pool)).find(
        (candidate) => candidate.key === "webhook-recovery-scan",
      );
      expect(check).toMatchObject({ healthy: false, severity: "warning" });
      expect(check?.detail).toContain(
        "Last scanner result: GitHub response did not match the recovery contract.",
      );
    } finally {
      await pool.query(
        "DELETE FROM installations WHERE github_installation_id = 900035",
      );
    }
  });

  test("counts a review failure only when the service is at fault", async () => {
    const installation = await pool.query<{ id: string }>(
      `INSERT INTO installations
         (github_installation_id, account_login, account_type, suspended)
       VALUES (900036, 'monitor-outcome', 'Organization', false) RETURNING id`,
    );
    const repository = await pool.query<{ id: string }>(
      `INSERT INTO repositories (installation_id, github_repo_id, full_name, enabled)
       VALUES ($1, 900036001, 'monitor-outcome/service', true) RETURNING id`,
      [installation.rows[0]!.id],
    );
    const repositoryId = repository.rows[0]!.id;
    const insertFailure = async (prNumber: number, message: string) => {
      await pool.query(
        `INSERT INTO reviews
           (repository_id, pr_number, head_sha, base_sha, status, trigger_source,
            error_message, queued_at, finished_at)
         VALUES ($1, $2, $3, $4, 'failed', 'unknown', $5,
                 now() - interval '5 minutes', now() - interval '5 minutes')`,
        [repositoryId, prNumber, "a".repeat(40), "b".repeat(40), message],
      );
    };
    const operationalCheck = async () =>
      (await runDatabaseMonitoringChecks(pool)).find(
        (check) => check.key === "review-operational-failures",
      );
    // Spelled out rather than mapped over the exported list: a fixture derived
    // from the value under test passes whatever that value becomes.
    const benign = [
      "Hosted inference allowance is unavailable or fully reserved.",
      "Hosted review service is temporarily unavailable.",
      "pull request is no longer eligible for publication",
    ];
    try {
      expect([...NON_OPERATIONAL_REVIEW_FAILURE_MESSAGES] as string[]).toEqual(benign);
      for (const [index, message] of benign.entries()) {
        await insertFailure(700 + index, message);
      }
      expect(await operationalCheck()).toMatchObject({ healthy: true });

      // An unattributed failure is exactly the kind worth waking someone for.
      await insertFailure(799, "");
      expect(await operationalCheck()).toMatchObject({ healthy: false });
    } finally {
      await pool.query(
        "DELETE FROM installations WHERE github_installation_id = 900036",
      );
    }
  });

  test("retains operational failures across age, retry, recovery, and head supersession", async () => {
    const installation = await pool.query<{ id: string }>(
      `INSERT INTO installations
         (github_installation_id, account_login, account_type, suspended)
       VALUES (900039, 'monitor-recovery', 'Organization', false) RETURNING id`,
    );
    const repository = await pool.query<{ id: string }>(
      `INSERT INTO repositories (installation_id, github_repo_id, full_name, enabled)
       VALUES ($1, 900039001, 'monitor-recovery/service', true) RETURNING id`,
      [installation.rows[0]!.id],
    );
    const repositoryId = repository.rows[0]!.id;
    const insertReview = async (
      prNumber: number,
      status: string,
      head = "a".repeat(40),
      envelope: unknown = null,
      errorMessage: string | null = null,
    ) => {
      const result = await pool.query<{ id: string }>(
        `INSERT INTO reviews
           (repository_id, pr_number, head_sha, base_sha, status, envelope,
            error_message, queued_at, finished_at)
         VALUES ($1, $2, $3, $4, $5::review_status, $6, $7, now() - interval '8 hours',
                 CASE WHEN $5::review_status IN ('completed', 'failed', 'stale')
                   THEN now() - interval '7 hours' ELSE NULL END)
         RETURNING id`,
        [repositoryId, prNumber, head, "b".repeat(40), status,
          JSON.stringify(envelope), errorMessage],
      );
      return result.rows[0]!.id;
    };
    const check = async () => (await runDatabaseMonitoringChecks(pool)).find(
      (candidate) => candidate.key === "review-operational-failures",
    );
    const sentinel = { findings: [{ path: ".postil/operational" }] };
    try {
      await insertReview(1000, "completed", undefined, sentinel);
      expect(await check()).toMatchObject({ healthy: false });
      expect((await check())?.detail).toContain("1 unresolved terminal review failures");

      // A retry has not repaired the failed verdict merely by starting.
      const retry = await insertReview(1000, "queued");
      expect(await check()).toMatchObject({ healthy: false });
      await pool.query("UPDATE reviews SET status = 'running' WHERE id = $1", [retry]);
      expect(await check()).toMatchObject({ healthy: false });
      await pool.query(
        "UPDATE reviews SET status = 'completed', envelope = $2, finished_at = now() WHERE id = $1",
        [retry, JSON.stringify({ findings: [] })],
      );
      expect(await check()).toMatchObject({ healthy: true });

      // Completion order must not revive a superseded older attempt.
      await pool.query(
        "UPDATE reviews SET finished_at = now() + interval '1 minute' WHERE repository_id = $1 AND id < $2",
        [repositoryId, retry],
      );
      expect(await check()).toMatchObject({ healthy: true });
      await insertReview(1000, "failed");
      expect(await check()).toMatchObject({ healthy: false });
      await insertReview(1001, "completed", undefined, { findings: [] });
      expect(await check()).toMatchObject({ healthy: false });
      await insertReview(1000, "queued", "c".repeat(40));
      expect(await check()).toMatchObject({ healthy: true });

      // A terminal expected skip replaces the previous same-head failure.
      await insertReview(1002, "failed");
      expect(await check()).toMatchObject({ healthy: false });
      await insertReview(1002, "failed", undefined, null,
        "pull request is no longer eligible for publication");
      expect(await check()).toMatchObject({ healthy: true });
      await insertReview(1003, "completed", undefined, sentinel);
      expect(await check()).toMatchObject({ healthy: false });
      await insertReview(1003, "stale");
      expect(await check()).toMatchObject({ healthy: true });

      for (const [index, envelope] of [
        {
          findings: [{ path: ".postil/model-output" }],
          modelIncidents: [{ phase: "review", category: "invalidOutput", recovered: false }],
        },
        {
          findings: [{ path: ".postil/provider" }],
          modelIncidents: [{ phase: "scorer", category: "providerError", recovered: false }],
        },
      ].entries()) {
        const prNumber = 1010 + index;
        await insertReview(prNumber, "completed", undefined, envelope);
        expect(await check()).toMatchObject({ healthy: false });
        const closedChecks = await runDatabaseMonitoringChecks(pool, { github: {
          getInstallationToken: async () => crypto.randomUUID(),
          listOpenPullRequestHeadsPage: async () => emptyPage,
        } });
        expect(closedChecks.find((item) => item.key === "review-operational-failures"))
          .toMatchObject({ healthy: true });
        expect(closedChecks.find((item) => item.key === "invalid-model-output"))
          .toMatchObject({ healthy: true });
        expect(closedChecks.find((item) => item.key === "scorer-failures"))
          .toMatchObject({ healthy: true });
        await insertReview(prNumber, "queued", "c".repeat(40));
        expect(await check()).toMatchObject({ healthy: true });
      }

      await insertReview(1020, "completed", undefined, sentinel);
      await pool.query("UPDATE repositories SET enabled = false WHERE id = $1", [repositoryId]);
      expect(await check()).toMatchObject({ healthy: true });
      await pool.query("UPDATE repositories SET enabled = true WHERE id = $1", [repositoryId]);
      await pool.query("UPDATE installations SET suspended = true WHERE id = $1", [installation.rows[0]!.id]);
      expect(await check()).toMatchObject({ healthy: true });
    } finally {
      await pool.query("DELETE FROM installations WHERE github_installation_id = 900039");
    }
  });

  test("pages for invalid model output only when the run could not recover", async () => {
    const installation = await pool.query<{ id: string }>(
      `INSERT INTO installations
         (github_installation_id, account_login, account_type, suspended)
       VALUES (900037, 'monitor-incident', 'Organization', false) RETURNING id`,
    );
    const repository = await pool.query<{ id: string }>(
      `INSERT INTO repositories (installation_id, github_repo_id, full_name, enabled)
       VALUES ($1, 900037001, 'monitor-incident/service', true) RETURNING id`,
      [installation.rows[0]!.id],
    );
    const insertCompleted = async (prNumber: number, incident: unknown) => {
      await pool.query(
        `INSERT INTO reviews
           (repository_id, pr_number, head_sha, base_sha, status, trigger_source,
            envelope, queued_at, finished_at)
         VALUES ($1, $2, $3, $4, 'completed', 'unknown', $5,
                 now() - interval '5 minutes', now() - interval '5 minutes')`,
        [
          repository.rows[0]!.id,
          prNumber,
          "c".repeat(40),
          "d".repeat(40),
          JSON.stringify({ modelIncidents: [incident] }),
        ],
      );
    };
    const invalidOutputCheck = async () =>
      (await runDatabaseMonitoringChecks(pool)).find(
        (check) => check.key === "invalid-model-output",
      );
    try {
      await insertCompleted(800, {
        phase: "review",
        category: "invalidOutput",
        recovered: true,
        recovery: "repair",
      });
      expect(await invalidOutputCheck()).toMatchObject({ healthy: true });

      // One unrecovered failure in the window is a flaky upstream completion
      // and stays below the paging threshold; a burst pages.
      await insertCompleted(801, {
        phase: "review",
        category: "invalidOutput",
        recovered: false,
      });
      expect(await invalidOutputCheck()).toMatchObject({
        healthy: true,
        detail: "1 count observed; threshold 2.",
      });
      await insertCompleted(802, {
        phase: "review",
        category: "invalidOutput",
        recovered: false,
      });
      await insertCompleted(803, {
        phase: "review",
        category: "invalidOutput",
        recovered: false,
      });
      expect(await invalidOutputCheck()).toMatchObject({ healthy: false });
    } finally {
      await pool.query(
        "DELETE FROM installations WHERE github_installation_id = 900037",
      );
    }
  });

  test("separates outstanding sentinel health from recent classified failure rates", async () => {
    const installation = await pool.query<{ id: string }>(
      `INSERT INTO installations
         (github_installation_id, account_login, account_type, suspended)
       VALUES (900038, 'monitor-classification', 'Organization', false) RETURNING id`,
    );
    const repository = await pool.query<{ id: string }>(
      `INSERT INTO repositories (installation_id, github_repo_id, full_name, enabled)
       VALUES ($1, 900038001, 'monitor-classification/service', true) RETURNING id`,
      [installation.rows[0]!.id],
    );
    const repositoryId = repository.rows[0]!.id;
    // Every scenario is inserted as a burst of three reviews so the
    // classification is observed above the model-quality paging threshold.
    const insertCompleted = async (prNumber: number, envelope: unknown) => {
      for (let copy = 0; copy < 3; copy += 1) {
        await pool.query(
          `INSERT INTO reviews
             (repository_id, pr_number, head_sha, base_sha, status, trigger_source,
              envelope, queued_at, finished_at)
           VALUES ($1, $2, $3, $4, 'completed', 'unknown', $5,
                   now() - interval '5 minutes', now() - interval '5 minutes')`,
          [
            repositoryId,
            prNumber * 10 + copy,
            "e".repeat(40),
            "f".repeat(40),
            JSON.stringify(envelope),
          ],
        );
      }
    };
    const classifiedChecks = async () => {
      const checks = await runDatabaseMonitoringChecks(pool);
      return Object.fromEntries(
        checks
          .filter((check) =>
            [
              "review-operational-failures",
              "scorer-failures",
              "invalid-model-output",
            ].includes(check.key),
          )
          .map((check) => [check.key, check.healthy]),
      );
    };
    const clearReviews = () =>
      pool.query("DELETE FROM reviews WHERE repository_id = $1", [repositoryId]);

    try {
      await insertCompleted(900, {
        findings: [{ path: ".postil/provider" }],
        modelIncidents: [
          { phase: "scorer", category: "providerError", recovered: false },
        ],
      });
      expect(await classifiedChecks()).toEqual({
        "review-operational-failures": false,
        "scorer-failures": false,
        "invalid-model-output": true,
      });

      await clearReviews();
      await insertCompleted(901, {
        findings: [{ path: ".postil/model-output" }],
        scorerError: "invalid scorer output",
        modelIncidents: [
          { phase: "scorer", category: "invalidOutput", recovered: false },
        ],
      });
      expect(await classifiedChecks()).toEqual({
        "review-operational-failures": false,
        "scorer-failures": true,
        "invalid-model-output": false,
      });

      await clearReviews();
      await insertCompleted(902, {
        findings: [{ path: ".postil/operational" }],
        modelIncidents: [],
      });
      expect(await classifiedChecks()).toEqual({
        "review-operational-failures": false,
        "scorer-failures": true,
        "invalid-model-output": true,
      });

      await clearReviews();
      await insertCompleted(903, {
        findings: [{ path: ".postil/operational" }],
        modelIncidents: [
          { phase: "scorer", category: "providerError", recovered: false },
        ],
      });
      expect(await classifiedChecks()).toEqual({
        "review-operational-failures": false,
        "scorer-failures": false,
        "invalid-model-output": true,
      });

      await clearReviews();
      await insertCompleted(904, {
        findings: [{ path: ".postil/provider" }],
        modelIncidents: [
          { phase: "scorer", category: "timeout", recovered: false },
        ],
      });
      expect(await classifiedChecks()).toEqual({
        "review-operational-failures": false,
        "scorer-failures": false,
        "invalid-model-output": true,
      });

      await clearReviews();
      await insertCompleted(905, {
        findings: [
          { path: ".postil/provider" },
          { path: ".postil/model-output" },
        ],
        modelIncidents: [
          { phase: "scorer", category: "providerError", recovered: false },
          { phase: "review", category: "invalidOutput", recovered: false },
        ],
      });
      expect(await classifiedChecks()).toEqual({
        "review-operational-failures": false,
        "scorer-failures": false,
        "invalid-model-output": false,
      });

      await clearReviews();
      await insertCompleted(906, {
        findings: [{ path: ".postil/provider" }],
        modelIncidents: [
          { phase: "scorer", category: "invalidOutput", recovered: false },
        ],
      });
      expect(await classifiedChecks()).toEqual({
        "review-operational-failures": false,
        "scorer-failures": true,
        "invalid-model-output": false,
      });

      await clearReviews();
      await insertCompleted(907, {
        findings: [{ path: ".postil/operational" }],
        scorerError: "invalid scorer output",
        modelIncidents: [
          { phase: "scorer", category: "invalidOutput", recovered: false },
        ],
      });
      expect(await classifiedChecks()).toEqual({
        "review-operational-failures": false,
        "scorer-failures": true,
        "invalid-model-output": false,
      });

      await clearReviews();
      await insertCompleted(908, {
        findings: [
          { path: ".postil/operational" },
          { path: ".postil/operational" },
        ],
        scorerError: "invalid scorer output",
        modelIncidents: [
          { phase: "scorer", category: "invalidOutput", recovered: false },
        ],
      });
      expect(await classifiedChecks()).toEqual({
        "review-operational-failures": false,
        "scorer-failures": true,
        "invalid-model-output": false,
      });
    } finally {
      await pool.query(
        "DELETE FROM installations WHERE github_installation_id = 900038",
      );
    }
  });

  test("retains failed check attempts, reports flapping, and prunes old evidence", async () => {
    const flapping = (checks: PrivateMonitoringCheck[]) =>
      checks.find((check) => check.key === "check-flapping");
    expect(flapping(await runDatabaseMonitoringChecks(pool))).toMatchObject({
      healthy: true,
      severity: "warning",
      group: "monitoring",
      detail: "0 failed attempts recovered by retry in 24 hours; threshold 2.",
    });

    expect(await acquirePrivateMonitorLease(pool, "monitor-a", NOW)).toBe(true);
    const pass = await startPrivateMonitoringPass(pool, "monitor-a", BUCKET, NOW);
    await finishPrivateMonitoringPass(
      pool,
      pass!,
      [
        {
          key: "public-site",
          group: "availability",
          severity: "critical",
          healthy: true,
          summary: "Public site responds",
          detail: "https://postil.dev/ returned HTTP 200. Recovered on attempt 3 after: https://postil.dev/ returned HTTP 503.",
          attempts: 3,
          attemptFailures: [
            "https://postil.dev/ returned HTTP 503.",
            "https://postil.dev/ request failed: Error: connection reset",
          ],
        },
        {
          key: "public-favicon",
          group: "availability",
          severity: "warning",
          healthy: true,
          summary: "Favicon responds",
          detail: "https://postil.dev/favicon.ico returned HTTP 200. Recovered on attempt 2 after: https://postil.dev/favicon.ico returned HTTP 502.",
          attempts: 2,
          attemptFailures: ["https://postil.dev/favicon.ico returned HTTP 502."],
        },
        {
          key: "redirect-about",
          group: "availability",
          severity: "warning",
          healthy: false,
          summary: "Legacy about route redirects",
          detail: "https://postil.dev/about returned HTTP 308 to https://postil.dev/elsewhere; expected https://postil.dev/why-postil.",
          attempts: 1,
          attemptFailures: [],
        },
      ],
      NOW,
    );

    const failures = await pool.query<{
      run_id: string;
      key: string;
      attempt: number;
      recovered: boolean;
      detail: string;
    }>(
      `SELECT run_id, key, attempt, recovered, detail
         FROM private_monitor_check_failures
        ORDER BY id`,
    );
    expect(failures.rows.map((row) => ({ ...row, run_id: Number(row.run_id) }))).toEqual([
      { run_id: pass!.runId, key: "public-site", attempt: 1, recovered: true, detail: "https://postil.dev/ returned HTTP 503." },
      { run_id: pass!.runId, key: "public-site", attempt: 2, recovered: true, detail: "https://postil.dev/ request failed: Error: connection reset" },
      { run_id: pass!.runId, key: "public-favicon", attempt: 1, recovered: true, detail: "https://postil.dev/favicon.ico returned HTTP 502." },
      {
        run_id: pass!.runId,
        key: "redirect-about",
        attempt: 1,
        recovered: false,
        detail: "https://postil.dev/about returned HTTP 308 to https://postil.dev/elsewhere; expected https://postil.dev/why-postil.",
      },
    ]);
    // Recovered attempts never opened an incident; the deterministic failure did.
    const incidents = await pool.query<{ key: string }>(
      "SELECT key FROM private_monitor_incidents ORDER BY key",
    );
    expect(incidents.rows.map((row) => row.key)).toEqual(["redirect-about"]);

    // The flapping check and the dashboard read a real-clock 24-hour window.
    await pool.query("UPDATE private_monitor_check_failures SET observed_at = now()");
    expect(flapping(await runDatabaseMonitoringChecks(pool))).toMatchObject({
      healthy: false,
      detail: "3 failed attempts recovered by retry in 24 hours; threshold 2. Recovered attempts by check: public-site 2, public-favicon 1.",
    });
    const dashboard = await getPrivateMonitoringDashboard(pool);
    expect(dashboard.checkFailures).toHaveLength(4);
    expect(dashboard.checkFailures[0]).toMatchObject({
      key: "redirect-about",
      recovered: false,
    });

    // Evidence older than the retention window, measured from the pass clock,
    // is pruned when a pass starts.
    await pool.query(
      "UPDATE private_monitor_check_failures SET observed_at = $1::timestamptz - interval '31 days' WHERE recovered",
      [NOW],
    );
    await pool.query(
      "UPDATE private_monitor_incident_events SET occurred_at = $1::timestamptz - interval '91 days'",
      [NOW],
    );
    const laterAt = new Date(NOW.getTime() + 5 * 60_000);
    expect(await acquirePrivateMonitorLease(pool, "monitor-a", laterAt)).toBe(true);
    await startPrivateMonitoringPass(
      pool,
      "monitor-a",
      new Date(BUCKET.getTime() + 5 * 60_000),
      laterAt,
    );
    const remaining = await pool.query<{ key: string }>(
      "SELECT key FROM private_monitor_check_failures ORDER BY id",
    );
    expect(remaining.rows.map((row) => row.key)).toEqual(["redirect-about"]);
    expect(
      Number((await pool.query("SELECT count(*)::int AS count FROM private_monitor_incident_events")).rows[0].count),
    ).toBe(0);
  });

  test("keeps opening evidence and records incident transitions", async () => {
    const failing: PrivateMonitoringCheck = {
      key: "public-site",
      group: "availability",
      severity: "critical",
      healthy: false,
      summary: "Public site responds",
      detail: "https://postil.dev/ request failed: TimeoutError: The operation was aborted due to timeout. Failed 3 attempts; first: https://postil.dev/ returned HTTP 502.",
      attempts: 3,
      attemptFailures: [
        "https://postil.dev/ returned HTTP 502.",
        "https://postil.dev/ returned HTTP 503.",
      ],
    };
    const runPass = async (offsetMinutes: number, check: PrivateMonitoringCheck) => {
      const at = new Date(NOW.getTime() + offsetMinutes * 60_000);
      expect(await acquirePrivateMonitorLease(pool, "monitor-a", at)).toBe(true);
      const pass = await startPrivateMonitoringPass(
        pool,
        "monitor-a",
        new Date(BUCKET.getTime() + offsetMinutes * 60_000),
        at,
      );
      await finishPrivateMonitoringPass(pool, pass!, [check], at);
      return at;
    };

    await runPass(0, failing);
    await runPass(5, {
      ...failing,
      detail: "https://postil.dev/ returned HTTP 503. Failed 3 attempts; first: https://postil.dev/ returned HTTP 503.",
    });
    const open = await getPrivateMonitoringDashboard(pool);
    expect(open.incidents[0]).toMatchObject({
      key: "public-site",
      state: "open",
      occurrenceCount: 2,
      detail: "https://postil.dev/ returned HTTP 503. Failed 3 attempts; first: https://postil.dev/ returned HTTP 503.",
      openedDetail: failing.detail,
    });

    const resolvedAt = await runPass(10, {
      ...failing,
      healthy: true,
      detail: "https://postil.dev/ returned HTTP 200.",
      attempts: 1,
      attemptFailures: [],
    });
    const resolved = await getPrivateMonitoringDashboard(pool);
    expect(resolved.incidents[0]).toMatchObject({
      key: "public-site",
      state: "resolved",
      detail: "https://postil.dev/ returned HTTP 200.",
      openedDetail: failing.detail,
    });
    expect(resolved.events.map((event) => ({
      key: event.key,
      transition: event.transition,
      detail: event.detail,
      occurrenceCount: event.occurrenceCount,
      firstDetectedAt: event.firstDetectedAt.toISOString(),
      occurredAt: event.occurredAt.toISOString(),
    }))).toEqual([
      {
        key: "public-site",
        transition: "resolved",
        detail: failing.detail,
        occurrenceCount: 2,
        firstDetectedAt: NOW.toISOString(),
        occurredAt: resolvedAt.toISOString(),
      },
      {
        key: "public-site",
        transition: "opened",
        detail: failing.detail,
        occurrenceCount: 1,
        firstDetectedAt: NOW.toISOString(),
        occurredAt: NOW.toISOString(),
      },
    ]);
    expect(resolved.events[0]?.summary).toBe("Public site is unavailable");

    // Reopening captures fresh evidence and a new opened transition.
    await runPass(15, {
      ...failing,
      detail: "https://postil.dev/ returned HTTP 500. Failed 3 attempts; first: https://postil.dev/ returned HTTP 500.",
    });
    const reopened = await getPrivateMonitoringDashboard(pool);
    expect(reopened.incidents[0]).toMatchObject({
      state: "open",
      occurrenceCount: 1,
      openedDetail: "https://postil.dev/ returned HTTP 500. Failed 3 attempts; first: https://postil.dev/ returned HTTP 500.",
    });
    expect(reopened.events.map((event) => event.transition)).toEqual([
      "opened",
      "resolved",
      "opened",
    ]);
  });

  test("reports rejected external heartbeat delivery as its own incident", async () => {
    const delivery = (checks: PrivateMonitoringCheck[]) =>
      checks.find((check) => check.key === "monitor-heartbeat-delivery");
    expect(delivery(await runDatabaseMonitoringChecks(pool))).toMatchObject({
      healthy: true,
      group: "monitoring",
      severity: "critical",
      detail: "No external heartbeat URL is configured.",
    });
    expect(
      delivery(
        await runDatabaseMonitoringChecks(pool, { externalHeartbeatConfigured: true }),
      ),
    ).toMatchObject({
      healthy: false,
      detail: "No external heartbeat has ever been accepted; threshold 900.",
    });

    await deliverExternalMonitorHeartbeat(pool, {
      url: "https://beat.example.test/api/pings/example",
      instanceId: "monitor-a",
      fetchImpl: async () => new Response(null, { status: 204 }),
    });
    expect(
      delivery(
        await runDatabaseMonitoringChecks(pool, { externalHeartbeatConfigured: true }),
      ),
    ).toMatchObject({ healthy: true });

    await pool.query(
      `UPDATE service_heartbeats
          SET observed_at = now() - interval '20 minutes'
        WHERE component = 'monitor-heartbeat-delivery'`,
    );
    await expect(
      deliverExternalMonitorHeartbeat(pool, {
        url: "https://beat.example.test/api/pings/example",
        instanceId: "monitor-a",
        fetchImpl: async () =>
          new Response("402: Your account currently has no access to the heartbeat feature", {
            status: 402,
          }),
      }),
    ).rejects.toThrow("external monitor heartbeat returned HTTP 402");
    const rejected = delivery(
      await runDatabaseMonitoringChecks(pool, { externalHeartbeatConfigured: true }),
    );
    expect(rejected?.healthy).toBe(false);
    expect(rejected?.detail).toMatch(
      /^1,2\d\d seconds since the external heartbeat was accepted; threshold 900\. Last delivery result: external monitor heartbeat returned HTTP 402: 402: Your account currently has no access to the heartbeat feature$/,
    );
    expect((await getPrivateMonitoringDashboard(pool)).state.heartbeatDeliveryError).toBe(
      "external monitor heartbeat returned HTTP 402: 402: Your account currently has no access to the heartbeat feature",
    );
  });
});

async function customerServiceNotifications(pool: Pool, orgId: number): Promise<Array<{
  idempotency_key: string;
  category: string;
  visibility: string;
}>> {
  return (
    await pool.query<{
      idempotency_key: string;
      category: string;
      visibility: string;
    }>(
      `SELECT idempotency_key, category, visibility
         FROM customer_notification_events
        WHERE org_id = $1
        ORDER BY id`,
      [orgId],
    )
  ).rows;
}
