import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";

import type { Pool } from "pg";

import { createEphemeralDatabase, type EphemeralDatabase } from "./ephemeral-database";

/**
 * Watchdog kill semantics against a real Postgres. The row's `startedAt`
 * clock starts before the CLI subprocess's own kill-timer does (token mint +
 * two check-run creates happen first), so a review can legitimately still be
 * completing when the watchdog's cutoff test says it's stuck. The guarded
 * `status = 'running'` update is the compare-and-swap that must let only one
 * side win; the loser must not call the GitHub API a second time for the
 * same check-runs. Set POSTIL_TEST_DATABASE_URL to run; skipped otherwise.
 */

const TEST_URL = process.env.POSTIL_TEST_DATABASE_URL;
const describeDb = TEST_URL ? describe : describe.skip;
const ORIGINAL_PUBLIC_URL = process.env.POSTIL_PUBLIC_URL;

let tokenCalls = 0;
let failCheckRunsCalls = 0;

// Spread the real module: `@/lib/github/checks` (pulled in transitively via
// `./respond`) imports `apiBase` from this same module, so a bare override
// object missing it breaks that unrelated import chain.
const realAppAuth = await import("@/lib/github/app-auth");
mock.module("@/lib/github/app-auth", () => ({
  ...realAppAuth,
  getInstallationToken: async () => {
    tokenCalls++;
    return "ghs_test_token";
  },
}));

// Spread the real module here too: `./respond` (pulled in transitively)
// imports `resolveLlmConfig`/`runCli` from the same file.
const realReview = await import("@/worker/review");
mock.module("@/worker/review", () => ({
  ...realReview,
  failCheckRuns: async () => {
    failCheckRunsCalls++;
  },
}));

const schemaModule = await import("@/lib/db/schema");
const schema = schemaModule;
const { failStuckReview, watchdogPass } = await import("@/worker/watchdog");
const { closeDb, getDb } = await import("@/lib/db");

describeDb("watchdog stuck-review kill", () => {
  let db: EphemeralDatabase;
  let pool: Pool;

  beforeAll(async () => {
    db = await createEphemeralDatabase("watchdog");
    pool = db.pool;
    // watchdogPass() reaches the database through the getDb() singleton,
    // which is keyed off DATABASE_URL rather than this suite's own pool.
    process.env.DATABASE_URL = db.url;
  }, 30_000);

  beforeEach(async () => {
    process.env.POSTIL_PUBLIC_URL = "https://postil.dev";
    tokenCalls = 0;
    failCheckRunsCalls = 0;
    await pool.query(
      "TRUNCATE private_worker_rehearsals, respond_deliveries, jobs RESTART IDENTITY",
    );
    await pool.query(
      "TRUNCATE reviews, repositories, installations, organizations RESTART IDENTITY CASCADE",
    );
  });

  afterAll(async () => {
    // Release the getDb() singleton's connection before dropping the
    // database it points at, or the drop fails with "database is being
    // accessed by other users".
    await closeDb();
    await db?.drop();
    if (ORIGINAL_PUBLIC_URL === undefined) delete process.env.POSTIL_PUBLIC_URL;
    else process.env.POSTIL_PUBLIC_URL = ORIGINAL_PUBLIC_URL;
  }, 30_000);

  async function seedRepo(): Promise<number> {
    const org = await pool.query<{ id: string }>(
      "INSERT INTO organizations (slug, name, github_org_id) VALUES ('octo', 'octo', 999) RETURNING id",
    );
    const inst = await pool.query<{ id: string }>(
      `INSERT INTO installations (github_installation_id, org_id, account_login, account_type, suspended)
       VALUES (42, $1, 'octo', 'Organization', false) RETURNING id`,
      [org.rows[0]!.id],
    );
    const repo = await pool.query<{ id: string }>(
      `INSERT INTO repositories (installation_id, github_repo_id, full_name, private, enabled)
       VALUES ($1, 7777, 'octo/repo', false, true) RETURNING id`,
      [inst.rows[0]!.id],
    );
    return Number(repo.rows[0]!.id);
  }

  async function seedStuckReview(
    repositoryId: number,
    startedAt = new Date(Date.now() - 20 * 60 * 1000),
  ): Promise<number> {
    const row = await pool.query<{ id: string }>(
      `INSERT INTO reviews
        (repository_id, pr_number, head_sha, base_sha, status, started_at,
         publication_lifecycle_reconciled_at)
       VALUES ($1, 1, 'head', 'base', 'running', $2, NULL) RETURNING id`,
      [repositoryId, startedAt],
    );
    return Number(row.rows[0]!.id);
  }

  test("managed drains recover abandoned work and leave both feedback scans to the worker", async () => {
    const repo = await seedRepo();
    await pool.query(
      `WITH review AS (
         INSERT INTO reviews (repository_id, pr_number, head_sha, base_sha, status,
                              source_github_installation_id, finished_at)
         VALUES ($1, 1, 'head', 'base', 'completed', 42, now()) RETURNING id
       )
       INSERT INTO finding_publications
         (review_id, finding_id, stable_identity, initial_state, current_state, github_comment_id)
       SELECT id, 'finding', true, 'inline', 'inline', '123' FROM review`, [repo],
    );
    await pool.query(
      `INSERT INTO jobs (kind, payload, status, attempts, max_attempts, locked_at, locked_by)
       VALUES ('webhook-dispatch', '{}', 'running', 1, 5, now() - interval '1 hour', 'gone')`,
    );
    const queued = async () => (await pool.query(
      `SELECT kind FROM jobs WHERE status = 'queued'
         AND kind IN ('webhook-dispatch', 'finding-feedback-reconciliation', 'review-feedback-reconciliation')
       ORDER BY kind`,
    )).rows.map(row => row.kind);
    await pool.query("UPDATE review_feedback_control SET mode = 'enabled' WHERE id = 1");
    try {
      await watchdogPass(new Date(), { scheduleFeedback: false });
      expect(await queued()).toEqual(["webhook-dispatch"]);
      await watchdogPass();
      expect(await queued()).toEqual([
        "finding-feedback-reconciliation", "review-feedback-reconciliation", "webhook-dispatch",
      ]);
    } finally {
      await pool.query("UPDATE review_feedback_control SET mode = 'disabled' WHERE id = 1");
    }
  });

  async function reviewStatus(reviewId: number): Promise<string> {
    const row = await pool.query<{ status: string }>("SELECT status FROM reviews WHERE id = $1", [
      reviewId,
    ]);
    return row.rows[0]!.status;
  }

  async function stagePublication(
    reviewId: number,
    observedAt = new Date(),
  ): Promise<void> {
    await pool.query(
      `UPDATE reviews
          SET envelope = '{"version":1,"findings":[],"gate":{"failing":false}}'::jsonb
        WHERE id = $1`,
      [reviewId],
    );
    await pool.query(
      `INSERT INTO review_publication_receipts (review_id, observed_at)
       VALUES ($1, $2)`,
      [reviewId, observedAt],
    );
  }

  test("kills a review stuck past the deadline and completes its check-runs once", async () => {
    const repositoryId = await seedRepo();
    const now = new Date("2026-07-10T12:20:00.000Z");
    const startedAt = new Date("2026-07-10T12:00:00.000Z");
    const reviewId = await seedStuckReview(repositoryId, startedAt);

    const result = await watchdogPass(now);

    expect(result.killed).toBe(1);
    expect(await reviewStatus(reviewId)).toBe("failed");
    expect(tokenCalls).toBe(0);
    expect(failCheckRunsCalls).toBe(0);
    const cleanup = await pool.query<{ kind: string; payload: Record<string, unknown> }>(
      "SELECT kind, payload FROM jobs",
    );
    expect(cleanup.rows).toHaveLength(1);
    expect(cleanup.rows[0]!.kind).toBe("check-run-cleanup");
    expect(cleanup.rows[0]!.payload).toMatchObject({
      installationId: 42,
      repoFullName: "octo/repo",
      headSha: "head",
      advisoryCheckRunMayExist: true,
      detailsUrl: expect.stringMatching(
        /^https:\/\/postil\.dev\/orgs\/octo\/runs\/[0-9a-f-]+$/,
      ),
      message: expect.stringContaining("watchdog:"),
    });
    const timestamps = await pool.query<{
      started_at: Date;
      finished_at: Date;
      error_message: string;
    }>("SELECT started_at, finished_at, error_message FROM reviews WHERE id = $1", [reviewId]);
    expect(timestamps.rows[0]!.started_at).toEqual(startedAt);
    expect(timestamps.rows[0]!.finished_at).toEqual(now);
    expect(timestamps.rows[0]!.error_message).toContain("after 20m 0s of worker runtime");
  });

  test("does not touch a review that is no longer running", async () => {
    const repositoryId = await seedRepo();
    const reviewId = await seedStuckReview(repositoryId);
    // Simulate the worker completing normally between the deadline passing
    // and the watchdog pass running.
    await pool.query("UPDATE reviews SET status = 'completed' WHERE id = $1", [reviewId]);

    const result = await watchdogPass();

    expect(result.killed).toBe(0);
    expect(await reviewStatus(reviewId)).toBe("completed");
    expect(tokenCalls).toBe(0);
    expect(failCheckRunsCalls).toBe(0);
  });

  test("does not fail a staged publication while its exact checks are reconciled", async () => {
    const repositoryId = await seedRepo();
    const reviewId = await seedStuckReview(repositoryId);
    await stagePublication(reviewId);

    const result = await watchdogPass();

    expect(result.killed).toBe(0);
    expect(await reviewStatus(reviewId)).toBe("running");
    const cleanup = await pool.query(
      "SELECT id FROM jobs WHERE kind = 'check-run-cleanup'",
    );
    expect(cleanup.rows).toHaveLength(0);
  });

  test("does not fail a staged publication that is within the reconciliation budget", async () => {
    const repositoryId = await seedRepo();
    const startedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const reviewId = await seedStuckReview(repositoryId, startedAt);
    await stagePublication(reviewId, new Date(Date.now() - 59 * 60 * 1000));

    const result = await watchdogPass();

    expect(result.killed).toBe(0);
    expect(await reviewStatus(reviewId)).toBe("running");
    const cleanup = await pool.query(
      "SELECT id FROM jobs WHERE kind = 'check-run-cleanup'",
    );
    expect(cleanup.rows).toHaveLength(0);
  });

  test("fails a staged publication past the reconciliation budget and completes its check-runs", async () => {
    const repositoryId = await seedRepo();
    const startedAt = new Date(Date.now() - 61 * 60 * 1000);
    const reviewId = await seedStuckReview(repositoryId, startedAt);
    await stagePublication(reviewId, startedAt);
    await pool.query(
      `UPDATE reviews SET advisory_check_run_id = 501, gate_check_run_id = 502
        WHERE id = $1`,
      [reviewId],
    );

    const result = await watchdogPass();

    expect(result.killed).toBe(1);
    expect(await reviewStatus(reviewId)).toBe("failed");
    const errorMessage = await pool.query<{ error_message: string }>(
      "SELECT error_message FROM reviews WHERE id = $1",
      [reviewId],
    );
    // The message reports why publication could not be verified, not that
    // the review timed out: it did complete, GitHub just never confirmed it.
    expect(errorMessage.rows[0]!.error_message).toContain(
      "could not be verified",
    );
    expect(errorMessage.rows[0]!.error_message).not.toContain(
      "review exceeded",
    );
    const cleanup = await pool.query<{
      kind: string;
      payload: Record<string, unknown>;
    }>("SELECT kind, payload FROM jobs WHERE kind = 'check-run-cleanup'");
    expect(cleanup.rows).toHaveLength(1);
    expect(cleanup.rows[0]!.payload).toMatchObject({
      installationId: 42,
      repoFullName: "octo/repo",
      advisoryCheckRunId: 501,
      gateCheckRunId: 502,
      advisoryCheckRunMayExist: false,
      gateCheckRunMayExist: false,
      publicationIncomplete: true,
      message: expect.stringContaining("could not be verified"),
    });
  });

  test("fails a completed review whose thread lifecycle remains unreconciled", async () => {
    const repositoryId = await seedRepo();
    const finishedAt = new Date(Date.now() - 61 * 60 * 1000);
    const reviewId = await seedStuckReview(repositoryId, finishedAt);
    await pool.query(
      `UPDATE reviews
          SET status = 'completed',
              envelope = '{"version":1,"findings":[],"gate":{"failing":false}}'::jsonb,
              advisory_check_run_id = 601,
              gate_check_run_id = 602,
              finished_at = $2,
              publication_lifecycle_reconciled_at = NULL
        WHERE id = $1`,
      [reviewId, finishedAt],
    );

    const result = await watchdogPass();

    expect(result.killed).toBe(1);
    expect(await reviewStatus(reviewId)).toBe("failed");
    const cleanup = await pool.query<{
      kind: string;
      payload: Record<string, unknown>;
    }>("SELECT kind, payload FROM jobs WHERE kind = 'check-run-cleanup'");
    expect(cleanup.rows).toHaveLength(1);
    expect(cleanup.rows[0]!.payload).toMatchObject({
      advisoryCheckRunId: 601,
      gateCheckRunId: 602,
      publicationIncomplete: true,
      message: expect.stringContaining("publication lifecycle could not reconcile"),
    });
  });

  test("preserves a completed review whose thread lifecycle reconciled", async () => {
    const repositoryId = await seedRepo();
    const finishedAt = new Date(Date.now() - 61 * 60 * 1000);
    const reviewId = await seedStuckReview(repositoryId, finishedAt);
    await pool.query(
      `UPDATE reviews
          SET status = 'completed',
              envelope = '{"version":1,"findings":[],"gate":{"failing":false}}'::jsonb,
              advisory_check_run_id = 701,
              gate_check_run_id = 702,
              finished_at = $2,
              publication_lifecycle_reconciled_at = $2
        WHERE id = $1`,
      [reviewId, finishedAt],
    );

    const result = await watchdogPass();

    expect(result.killed).toBe(0);
    expect(await reviewStatus(reviewId)).toBe("completed");
    const cleanup = await pool.query(
      "SELECT id FROM jobs WHERE kind = 'check-run-cleanup'",
    );
    expect(cleanup.rows).toHaveLength(0);
  });

  test("completed-review cleanup loses the race to a lifecycle marker", async () => {
    const repositoryId = await seedRepo();
    const reviewId = await seedStuckReview(
      repositoryId,
      new Date(Date.now() - 61 * 60 * 1000),
    );
    await pool.query(
      `UPDATE reviews
          SET status = 'completed', finished_at = now() - interval '61 minutes',
              envelope = '{"version":1,"findings":[],"gate":{"failing":false}}'::jsonb,
              advisory_check_run_id = 701, gate_check_run_id = 702
        WHERE id = $1`,
      [reviewId],
    );
    const selected = await pool.query<{
      id: string;
      public_id: string;
      head_sha: string;
      started_at: Date;
      finished_at: Date;
      advisory_check_run_id: string;
      gate_check_run_id: string;
      full_name: string;
      github_installation_id: string;
      slug: string;
    }>(
      `SELECT review.id, review.public_id, review.head_sha, review.started_at,
              review.finished_at, review.advisory_check_run_id,
              review.gate_check_run_id, repository.full_name,
              installation.github_installation_id, organization.slug
         FROM reviews review
         JOIN repositories repository ON repository.id = review.repository_id
         JOIN installations installation ON installation.id = repository.installation_id
         LEFT JOIN organizations organization ON organization.id = installation.org_id
        WHERE review.id = $1`,
      [reviewId],
    );
    await pool.query(
      "UPDATE reviews SET publication_lifecycle_reconciled_at = now() WHERE id = $1",
      [reviewId],
    );
    const review = selected.rows[0]!;

    await expect(
      failStuckReview(
        getDb(),
        {
          id: Number(review.id),
          publicId: review.public_id,
          headSha: review.head_sha,
          startedAt: review.started_at,
          finishedAt: review.finished_at,
          publicationLifecycleRequiredAt: new Date(),
          publicationLifecycleReconciledAt: null,
          publicationStagedAt: null,
          advisoryCheckRunId: Number(review.advisory_check_run_id),
          gateCheckRunId: Number(review.gate_check_run_id),
          repoFullName: review.full_name,
          githubInstallationId: Number(review.github_installation_id),
          orgSlug: review.slug,
        },
        "stale watchdog selection",
        new Date(),
        { publicationIncomplete: true, expectedStatus: "completed" },
      ),
    ).resolves.toBe(false);
    expect(await reviewStatus(reviewId)).toBe("completed");
    const cleanup = await pool.query(
      "SELECT id FROM jobs WHERE kind = 'check-run-cleanup'",
    );
    expect(cleanup.rows).toHaveLength(0);
  });

  test("two concurrent passes over the same stuck review only kill it once", async () => {
    const repositoryId = await seedRepo();
    await seedStuckReview(repositoryId);

    // Two genuinely concurrent watchdog passes racing the same row: the
    // guarded `status = 'running'` update must let exactly one win.
    const [a, b] = await Promise.all([watchdogPass(), watchdogPass()]);

    expect(a.killed + b.killed).toBe(1);
    expect(tokenCalls).toBe(0);
    expect(failCheckRunsCalls).toBe(0);
    const cleanup = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM jobs WHERE kind = 'check-run-cleanup'",
    );
    expect(cleanup.rows[0]!.count).toBe("1");
  });

  test("recovers every stuck row before durable check-run cleanup", async () => {
    const repositoryId = await seedRepo();
    const firstReviewId = await seedStuckReview(repositoryId);
    const secondReviewId = await seedStuckReview(repositoryId);
    const stuckJob = await pool.query<{ id: string }>(`
      INSERT INTO jobs (kind, payload, status, attempts, max_attempts, locked_at, locked_by)
      VALUES (
        'review',
        '{"githubRepoId":7777,"repoFullName":"octo/repo","prNumber":7,"headSha":"stuck-head"}',
        'running', 1, 3, now() - interval '20 minutes', 'dead-worker'
      )
      RETURNING id
    `);
    const result = await watchdogPass(new Date());

    expect(result.killed).toBe(2);
    expect(await reviewStatus(firstReviewId)).toBe("failed");
    expect(await reviewStatus(secondReviewId)).toBe("failed");
    const job = await pool.query<{ status: string }>("SELECT status FROM jobs WHERE id = $1", [
      stuckJob.rows[0]!.id,
    ]);
    expect(job.rows[0]!.status).toBe("queued");
    const cleanups = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM jobs WHERE kind = 'check-run-cleanup'",
    );
    expect(cleanups.rows[0]!.count).toBe("2");
  });

  test("durably queues an exhausted respond job comment without external I/O", async () => {
    await pool.query(`
      INSERT INTO jobs (kind, payload, status, attempts, max_attempts, locked_at, locked_by)
      VALUES (
        'respond',
        '{"installationId":42,"repoFullName":"octo/repo","number":1}',
        'running', 3, 3, now() - interval '20 minutes', 'dead-worker'
      )
    `);
    const failedAfter = new Date();
    const first = await watchdogPass(failedAfter);
    const second = await watchdogPass(new Date());

    expect(first.killed).toBe(0);
    expect(second.killed).toBe(0);
    const jobs = await pool.query<{
      id: string;
      kind: string;
      status: string;
      run_after: Date;
      payload: Record<string, unknown>;
    }>(
      "SELECT id, kind, status, run_after, payload FROM jobs ORDER BY id",
    );
    expect(jobs.rows.map(({ kind, status }) => ({ kind, status }))).toEqual([
      { kind: "respond", status: "failed" },
      { kind: "respond-failure-comment", status: "queued" },
    ]);
    expect(jobs.rows[1]!.payload.respondJobId).toBe(Number(jobs.rows[0]!.id));
    expect(jobs.rows[0]!.run_after.getTime()).toBeGreaterThanOrEqual(failedAfter.getTime());
  });

  test("requeues exhausted gate reconciliation until GitHub is synchronized", async () => {
    await pool.query(`
      INSERT INTO jobs (kind, payload, status, attempts, max_attempts, locked_at, locked_by)
      VALUES (
        'gate-state-sync',
        '{"reviewId":7,"reviewPublicId":"00000000-0000-4000-8000-000000000007"}',
        'running', 5, 5, now() - interval '20 minutes', 'dead-worker'
      )
    `);

    await watchdogPass(new Date());

    const job = await pool.query<{ status: string }>(
      "SELECT status FROM jobs WHERE kind = 'gate-state-sync'",
    );
    expect(job.rows[0]?.status).toBe("queued");
  });

  test("fails exhausted check cleanup when a worker dies", async () => {
    await pool.query(`
      INSERT INTO jobs (kind, payload, status, attempts, max_attempts, locked_at, locked_by)
      VALUES (
        'check-run-cleanup',
        '{"installationId":42,"repoFullName":"octo/repo","advisoryCheckRunId":101,"gateCheckRunId":102,"message":"GitHub 503"}',
        'running', 5, 5, now() - interval '20 minutes', 'dead-worker'
      )
    `);

    await watchdogPass(new Date());

    const job = await pool.query<{ status: string; last_error: string }>(
      "SELECT status, last_error FROM jobs WHERE kind = 'check-run-cleanup'",
    );
    expect(job.rows[0]?.status).toBe("failed");
    expect(job.rows[0]?.last_error).toContain(
      "watchdog: failed stuck job after retry budget exhausted",
    );
  });

  test("requeues exhausted durable webhook work until its side effects complete", async () => {
    await pool.query(`
      INSERT INTO jobs (kind, payload, status, attempts, max_attempts, locked_at, locked_by)
      VALUES
        (
          'webhook-dispatch', '{"deliveryId":"delivery-7"}',
          'running', 5, 5, now() - interval '20 minutes', 'dead-worker'
        ),
        (
          'webhook-comment',
          '{"installationId":42,"repoFullName":"octo/repo","number":7,"body":"reply","sourceDeliveryId":"delivery-8"}',
          'running', 5, 5, now() - interval '20 minutes', 'dead-worker'
        ),
        (
          'github-reaction',
          '{"installationId":42,"repoFullName":"octo/repo","commentId":9,"sourceDeliveryId":"delivery-9"}',
          'running', 5, 5, now() - interval '20 minutes', 'dead-worker'
        )
    `);

    await watchdogPass(new Date());

    const jobs = await pool.query<{ kind: string; status: string }>(
      `SELECT kind, status
         FROM jobs
        WHERE kind IN ('webhook-dispatch', 'webhook-comment', 'github-reaction')
        ORDER BY kind`,
    );
    expect(jobs.rows).toEqual([
      { kind: "github-reaction", status: "queued" },
      { kind: "webhook-comment", status: "queued" },
      { kind: "webhook-dispatch", status: "queued" },
    ]);
  });

  test("promotes retained metadata after a review worker lease expires", async () => {
    const pending = {
      installationId: 42,
      githubRepoId: 7777,
      repoFullName: "octo/repo",
      prNumber: 7,
      headSha: "same-head",
      baseSha: "new-base",
      sourceDeliveryId: "edited-delivery",
      forceFullReview: true,
    };
    await pool.query(
      `INSERT INTO jobs
         (kind, payload, status, attempts, max_attempts, locked_at, locked_by)
       VALUES (
         'review', $1::jsonb, 'running', 3, 7,
         now() - interval '20 minutes', 'dead-review-worker'
       )`,
      [
        JSON.stringify({
          ...pending,
          baseSha: "old-base",
          sourceDeliveryId: "original-delivery",
          forceFullReview: false,
          _postilCoalescedReviewPayload: pending,
        }),
      ],
    );

    await watchdogPass(new Date());

    const row = await pool.query<{
      status: string;
      attempts: number;
      max_attempts: number;
      last_error: string | null;
      payload: Record<string, unknown>;
    }>(
      `SELECT status, attempts, max_attempts, last_error, payload
         FROM jobs
        WHERE kind = 'review' AND status = 'queued'`,
    );
    expect(row.rows[0]).toEqual({
      status: "queued",
      attempts: 0,
      max_attempts: 7,
      last_error: null,
      payload: pending,
    });
    const failed = await pool.query<{ status: string; attempts: number; last_error: string }>(
      `SELECT status, attempts, last_error
         FROM jobs
        WHERE kind = 'review' AND status = 'failed'`,
    );
    expect(failed.rows[0]).toEqual({
      status: "failed",
      attempts: 3,
      last_error: "[watchdog: failed stuck job and retained newer review]",
    });
  });

  test("a review within the deadline is left alone", async () => {
    const repositoryId = await seedRepo();
    const row = await pool.query<{ id: string }>(
      `INSERT INTO reviews (repository_id, pr_number, head_sha, base_sha, status, started_at)
       VALUES ($1, 2, 'head2', 'base2', 'running', now()) RETURNING id`,
      [repositoryId],
    );
    const reviewId = Number(row.rows[0]!.id);

    const result = await watchdogPass();

    expect(result.killed).toBe(0);
    expect(await reviewStatus(reviewId)).toBe("running");
    expect(tokenCalls).toBe(0);
  });
});
