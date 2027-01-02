import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

import { createCheckRun, GitHubHttpError } from "@/lib/github/checks";

import type { Pool, PoolClient } from "pg";

import { createEphemeralDatabase, type EphemeralDatabase } from "./ephemeral-database";
import {
  backoffMs,
  BoundedJobRetryError,
  claimJob as claimJobWithCapabilities,
  claimNextJob,
  completeJob,
  enqueueGithubReactionJobOnce,
  enqueueJob,
  enqueueRespondJobWithinHourlyCap,
  enqueueReviewJobOnce,
  failJob,
  isBoundedJobRetryError,
  nextClaimPollDelay,
  workerIdlePollMaxMs,
  queueDepth,
  requeueJobsOwnedBy,
  retryJobIndefinitely,
} from "@/lib/queue";
import {
  finalizeEscalationEmailRetirement,
  quiesceEscalationEmailJobs,
} from "@/lib/escalation-email-retirement";
import {
  activatePrivateReviewAuthorIdentity,
  activateReleaseJobs,
  PRIVATE_REVIEW_AUTHOR_CAPABILITY,
} from "@/lib/release-job-rollout";

/**
 * Queue claim semantics against a real Postgres (FOR UPDATE SKIP LOCKED
 * cannot be meaningfully unit-tested without one). Set
 * POSTIL_TEST_DATABASE_URL to run; the suite is skipped otherwise.
 */

const TEST_URL = process.env.POSTIL_TEST_DATABASE_URL;

const describeDb = TEST_URL ? describe : describe.skip;
const TEST_JOB_KINDS = ["review", "respond"] as const;

function claimJob(pool: Pool, workerId: string) {
  return claimJobWithCapabilities(pool, workerId, TEST_JOB_KINDS);
}

const capped = { perOrganizationConcurrency: 2 } as const;

function claimBudgetedJob(
  pool: Pool,
  workerId: string,
  perOrganizationConcurrency: number,
) {
  return claimJobWithCapabilities(pool, workerId, TEST_JOB_KINDS, {
    perOrganizationConcurrency,
  });
}

/**
 * Poll pacing after a claim returns nothing. Pure, so it runs without a
 * database: the distinction it encodes is what keeps a capped backlog from
 * waiting out the idle ceiling.
 */
describe("claim poll pacing", () => {
  const state = { idleDelayMs: 4_000, pollIntervalMs: 1_000, idlePollMaxMs: 900_000 };

  test("hosted idle backoff stays within one heartbeat interval before jitter", () => {
    const { env } = Bun.TOML.parse(readFileSync("fly.toml", "utf8")) as {
      env: Record<string, string>;
    };
    const pollIntervalMs = Number(env.WORKER_POLL_INTERVAL_MS);
    const heartbeatMs = Number(env.WORKER_HEARTBEAT_INTERVAL_MS);
    const idlePollMaxMs = workerIdlePollMaxMs(
      pollIntervalMs, Number(env.WORKER_IDLE_POLL_MAX_MS), true, heartbeatMs,
    );
    let idleDelayMs = pollIntervalMs;
    let elapsedMs = 0;
    // A quiet ten minutes should need at most 25 claim attempts per worker.
    for (let attempt = 0; attempt < 25 && elapsedMs < 600_000; attempt++) {
      const next = nextClaimPollDelay("empty", { idleDelayMs, pollIntervalMs, idlePollMaxMs });
      expect(next.sleepMs).toBeLessThanOrEqual(heartbeatMs);
      elapsedMs += next.sleepMs;
      idleDelayMs = next.idleDelayMs;
    }
    expect(elapsedMs).toBeGreaterThanOrEqual(600_000);
  });

  test("preserves self-hosted and heartbeat-free backoff and the base poll interval", () => {
    expect(workerIdlePollMaxMs(1_000, 900_000, false, 30_000)).toBe(900_000);
    expect(workerIdlePollMaxMs(1_000, 900_000, true, null)).toBe(900_000);
    expect(workerIdlePollMaxMs(60_000, 900_000, true, 30_000)).toBe(60_000);
    for (const maximum of [29_999, 30_000, 30_001]) {
      expect(workerIdlePollMaxMs(1_000, maximum, true, 30_000)).toBe(Math.min(maximum, 30_000));
    }
  });

  test("a deferred claim holds the base interval and leaves the idle delay alone", () => {
    expect(nextClaimPollDelay("deferred", state)).toEqual({
      sleepMs: 1_000,
      idleDelayMs: 4_000,
    });
  });

  test("an empty queue backs off toward the idle ceiling", () => {
    expect(nextClaimPollDelay("empty", state)).toEqual({
      sleepMs: 4_000,
      idleDelayMs: 8_000,
    });
  });

  test("the idle delay never passes its ceiling", () => {
    expect(
      nextClaimPollDelay("empty", { ...state, idleDelayMs: 800_000 }).idleDelayMs,
    ).toBe(900_000);
  });

  test("a claim error sleeps for the grown delay rather than the old one", () => {
    expect(nextClaimPollDelay("error", state)).toEqual({
      sleepMs: 8_000,
      idleDelayMs: 8_000,
    });
  });
});

describe("bounded job retry classification", () => {
  test("recognizes class instances and structural markers", () => {
    expect(isBoundedJobRetryError(new BoundedJobRetryError("retry"))).toBe(true);
    expect(
      isBoundedJobRetryError({
        [Symbol.for("postil.bounded-job-retry")]: true,
      }),
    ).toBe(true);
    expect(isBoundedJobRetryError(new Error("retry"))).toBe(false);
  });
});

describeDb("postgres job queue", () => {
  let db: EphemeralDatabase;
  let pool: Pool;

  beforeAll(async () => {
    db = await createEphemeralDatabase("queue");
    pool = db.pool;
  }, 30_000);

  beforeEach(async () => {
    await pool.query(
      "TRUNCATE private_worker_rehearsals, respond_deliveries, jobs, deployment_capabilities RESTART IDENTITY",
    );
  });

  afterAll(async () => {
    await db?.drop();
  }, 30_000);

  test("claim returns the oldest runnable job and marks it running", async () => {
    const id = await enqueueJob(pool, "review", { prNumber: 1 });
    const job = await claimJob(pool, "worker-a");
    expect(job).not.toBeNull();
    expect(job?.id).toBe(id);
    expect(job?.kind).toBe("review");
    expect(job?.payload).toEqual({ prNumber: 1 });
    expect(job?.attempts).toBe(1);
    expect(job?.createdAt).toBeInstanceOf(Date);
    expect(job?.lockedAt).toBeInstanceOf(Date);
    expect(job!.lockedAt.getTime()).toBeGreaterThanOrEqual(job!.createdAt.getTime());

    const row = await pool.query(
      "SELECT status, locked_by, created_at, locked_at FROM jobs WHERE id = $1",
      [id],
    );
    expect(row.rows[0].status).toBe("running");
    expect(row.rows[0].locked_by).toBe("worker-a");
    expect(job?.createdAt).toEqual(row.rows[0].created_at);
    expect(job?.lockedAt).toEqual(row.rows[0].locked_at);
  });

  test("leaves unsupported job kinds queued for a capable release", async () => {
    const unknownId = await enqueueJob(pool, "future-release-job", { version: 2 });
    const reviewId = await enqueueJob(pool, "review", { prNumber: 1 });

    const claimed = await claimJobWithCapabilities(pool, "current-worker", ["review"]);
    expect(claimed?.id).toBe(reviewId);
    expect(claimed?.kind).toBe("review");

    const unknown = await pool.query(
      "SELECT status, attempts, locked_by FROM jobs WHERE id = $1",
      [unknownId],
    );
    expect(unknown.rows[0]).toMatchObject({
      status: "queued",
      attempts: 0,
      locked_by: null,
    });
  });

  test("claims admitted acknowledgement work ahead of long review work", async () => {
    const reviewId = await enqueueJob(pool, "review", { prNumber: 1 });
    const reactionId = await enqueueJob(pool, "github-reaction", {
      sourceDeliveryId: "priority-reaction",
    });

    const claimed = await claimJobWithCapabilities(pool, "reaction-worker", [
      "review",
      "github-reaction",
    ]);
    expect(claimed?.id).toBe(reactionId);
    expect(claimed?.kind).toBe("github-reaction");
    expect(claimed?.id).not.toBe(reviewId);
  });

  test("reaction enqueue is lifetime-idempotent under concurrent redelivery", async () => {
    const payload = {
      installationId: 1,
      sourceInstallationId: 2,
      sourceOrgId: 3,
      githubRepoId: 4,
      repoFullName: "octo/repo",
      commentId: 5,
      commentKind: "issue_comment" as const,
      content: "eyes" as const,
      sourceDeliveryId: "reaction-delivery",
    };
    const inserted = await Promise.all(
      Array.from({ length: 12 }, () => enqueueGithubReactionJobOnce(pool, payload)),
    );
    expect(inserted.filter((id) => id !== null)).toHaveLength(1);

    await pool.query("UPDATE jobs SET status = 'done' WHERE kind = 'github-reaction'");
    expect(await enqueueGithubReactionJobOnce(pool, payload)).toBeNull();
  });

  test("serializes concurrent respond admission at the hourly cap", async () => {
    const admitted = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        enqueueRespondJobWithinHourlyCap(
          pool,
          {
            installationId: 991,
            repoFullName: "octo/capped",
            number: 7,
            isPr: false,
            comment: `request ${index}`,
            sourceDeliveryId: `capped-${index}`,
          },
          2,
        ),
      ),
    );

    expect(admitted.filter(({ id }) => id !== null)).toHaveLength(2);
    expect(admitted.filter(({ rateLimited }) => rateLimited)).toHaveLength(10);
    const existingIndex = admitted.findIndex(({ id }) => id !== null);
    expect(existingIndex).toBeGreaterThanOrEqual(0);
    await expect(
      enqueueRespondJobWithinHourlyCap(
        pool,
        {
          installationId: 991,
          repoFullName: "octo/capped",
          number: 7,
          isPr: false,
          comment: "retry",
          sourceDeliveryId: `capped-${existingIndex}`,
        },
        2,
      ),
    ).resolves.toEqual({ id: null, rateLimited: false });
  });

  test("stages new job kinds until the post-deploy capability activation", async () => {
    const id = await enqueueJob(pool, "billing-contact-verification", { orgId: 1 });
    const deliveryId = await enqueueJob(pool, "respond-delivery", { jobId: 9 });
    const staged = await pool.query<{ run_after: Date | string }>(
      "SELECT run_after FROM jobs WHERE id = $1",
      [id],
    );
    expect(String(staged.rows[0]?.run_after).toLowerCase()).toContain("infinity");

    // Reproduce the pre-capability worker query, which has no kind filter.
    const oldClaim = await pool.query(
      `SELECT id FROM jobs
       WHERE status = 'queued' AND run_after <= now()
       ORDER BY id LIMIT 1`,
    );
    expect(oldClaim.rows).toHaveLength(0);

    expect(await activateReleaseJobs(pool)).toBe(2);
    const nowRunnable = await pool.query<{ id: string }>(
      `SELECT id FROM jobs
       WHERE status = 'queued' AND run_after <= now()
       ORDER BY id`,
    );
    expect(nowRunnable.rows.map((row) => Number(row.id))).toEqual([id, deliveryId]);

    // Activation is idempotent, and later inserts are immediately runnable.
    expect(await activateReleaseJobs(pool)).toBe(0);
    const laterId = await enqueueJob(pool, "billing-contact-verification", { orgId: 2 });
    const later = await pool.query<{ runnable: boolean }>(
      "SELECT run_after <= now() AS runnable FROM jobs WHERE id = $1",
      [laterId],
    );
    expect(later.rows[0]?.runnable).toBe(true);
  });

  test("activates private author enforcement idempotently", async () => {
    expect(await activatePrivateReviewAuthorIdentity(pool)).toBe(true);
    expect(await activatePrivateReviewAuthorIdentity(pool)).toBe(false);
    const capability = await pool.query<{ name: string }>(
      "SELECT name FROM deployment_capabilities WHERE name = $1",
      [PRIVATE_REVIEW_AUTHOR_CAPABILITY],
    );
    expect(capability.rows).toEqual([{ name: PRIVATE_REVIEW_AUTHOR_CAPABILITY }]);
  });

  test("retires staged escalation email work and clears recipient material", async () => {
    const slug = `retirement-${randomUUID()}`;
    const organization = await pool.query<{ id: string }>(
      `INSERT INTO organizations (slug, name)
       VALUES ($1, 'Retirement test')
       RETURNING id`,
      [slug],
    );
    const organizationId = organization.rows[0]!.id;
    await pool.query(
      `INSERT INTO org_settings (
         org_id,
         escalation_email,
         escalation_email_pending,
         escalation_email_verified_at,
         escalation_email_verification_token_digest,
         escalation_email_verification_token_ciphertext,
         escalation_email_verification_expires_at
       ) VALUES ($1, 'verified@example.test', 'pending@example.test', now(), $2, $3, now())`,
      [organizationId, Buffer.from("digest"), Buffer.from("ciphertext")],
    );
    const jobId = await enqueueJob(pool, "escalation-notification", {
      repository: "private/repository",
      finding: "sensitive finding body",
    });

    const staged = await pool.query<{ run_after: Date | string }>(
      "SELECT run_after FROM jobs WHERE id = $1",
      [jobId],
    );
    expect(String(staged.rows[0]?.run_after).toLowerCase()).toContain("infinity");
    expect(await quiesceEscalationEmailJobs(pool)).toMatchObject({ running: 0 });

    const result = await finalizeEscalationEmailRetirement(pool);
    expect(result).toMatchObject({
      running: 0,
      terminalized: 1,
      redacted: 1,
      clearedOrganizations: 1,
    });
    const job = await pool.query(
      "SELECT status, payload, last_error FROM jobs WHERE id = $1",
      [jobId],
    );
    expect(job.rows[0]).toMatchObject({
      status: "done",
      payload: {
        retired: true,
        reason: "human escalation uses the pull request gate",
      },
    });
    expect(job.rows[0].last_error).toBeNull();
    const settings = await pool.query(
      `SELECT escalation_email, escalation_email_pending,
              escalation_email_verified_at,
              escalation_email_verification_token_digest,
              escalation_email_verification_token_ciphertext,
              escalation_email_verification_expires_at
       FROM org_settings WHERE org_id = $1`,
      [organizationId],
    );
    expect(Object.values(settings.rows[0] ?? {}).every((value) => value === null)).toBe(true);
    await pool.query("DELETE FROM organizations WHERE id = $1", [organizationId]);
  });

  test("quiescence persists while an old escalation email delivery is running", async () => {
    const queuedId = await enqueueJob(pool, "escalation-notification", { queued: true });
    const runningId = await enqueueJob(pool, "escalation-email-verification", {
      running: true,
    });
    await pool.query(
      `UPDATE jobs
       SET status = 'running', locked_at = now(), locked_by = 'old-worker'
       WHERE id = $1`,
      [runningId],
    );

    await expect(
      quiesceEscalationEmailJobs(pool, { timeoutMs: 0 }),
    ).rejects.toThrow(
      "1 retired escalation email job(s) are still running after drain",
    );
    const queued = await pool.query<{ run_after: Date | string }>(
      "SELECT run_after FROM jobs WHERE id = $1",
      [queuedId],
    );
    expect(String(queued.rows[0]?.run_after).toLowerCase()).toContain("infinity");

    expect(
      await failJob(
        pool,
        { id: runningId, attempts: 1, maxAttempts: 3, lockedBy: "old-worker" },
        "provider timeout",
      ),
    ).toBe("retried");
    let retried = await pool.query<{ run_after: Date | string }>(
      "SELECT run_after FROM jobs WHERE id = $1",
      [runningId],
    );
    expect(String(retried.rows[0]?.run_after).toLowerCase()).toContain("infinity");

    await pool.query(
      `UPDATE jobs
       SET status = 'running', locked_at = now(), locked_by = 'old-worker'
       WHERE id = $1`,
      [runningId],
    );
    await pool.query(
      `UPDATE jobs
       SET status = 'queued', locked_at = NULL, locked_by = NULL,
           last_error = 'watchdog retry', run_after = now()
       WHERE id = $1`,
      [runningId],
    );
    retried = await pool.query<{ run_after: Date | string }>(
      "SELECT run_after FROM jobs WHERE id = $1",
      [runningId],
    );
    expect(String(retried.rows[0]?.run_after).toLowerCase()).toContain("infinity");
  });

  test("quiescence drains a bounded in-flight escalation email delivery", async () => {
    const runningId = await enqueueJob(pool, "escalation-notification", {
      running: true,
    });
    await pool.query(
      `UPDATE jobs
       SET status = 'running', locked_at = now(), locked_by = 'old-worker'
       WHERE id = $1`,
      [runningId],
    );
    const finish = new Promise<void>((resolve, reject) => {
      setTimeout(() => {
        pool
          .query(
            `UPDATE jobs
             SET status = 'done', locked_at = NULL, locked_by = NULL
             WHERE id = $1`,
            [runningId],
          )
          .then(() => resolve(), reject);
      }, 25);
    });

    const result = await quiesceEscalationEmailJobs(pool, {
      timeoutMs: 1_000,
      pollMs: 10,
    });
    await finish;

    expect(result.running).toBe(0);
  });

  test("a locked row is skipped, not waited on (SKIP LOCKED)", async () => {
    const first = await enqueueJob(pool, "review", { n: 1 });
    const second = await enqueueJob(pool, "review", { n: 2 });

    // Hold a row lock on the first job in an open transaction.
    const holder: PoolClient = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM jobs WHERE id = $1 FOR UPDATE", [first]);

      // The claimer must skip the locked row and take the second job
      // immediately instead of blocking.
      const job = await claimJob(pool, "worker-b");
      expect(job?.id).toBe(second);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
  });

  test("two concurrent claims never take the same job", async () => {
    await enqueueJob(pool, "review", { n: 1 });
    await enqueueJob(pool, "review", { n: 2 });
    const [a, b] = await Promise.all([claimJob(pool, "w1"), claimJob(pool, "w2")]);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a?.id).not.toBe(b?.id);
  });

  test("one organization at its cap yields the next claim to another", async () => {
    const busy: number[] = [];
    for (let n = 1; n <= 5; n += 1) {
      busy.push(await enqueueJob(pool, "review", { sourceOrgId: 11, n }));
    }
    const waiting = await enqueueJob(pool, "review", { sourceOrgId: 22, n: 6 });

    expect((await claimBudgetedJob(pool, "w1", 2))?.id).toBe(busy[0]);
    expect((await claimBudgetedJob(pool, "w2", 2))?.id).toBe(busy[1]);
    expect((await claimBudgetedJob(pool, "w3", 2))?.id).toBe(waiting);
    expect(await claimBudgetedJob(pool, "w4", 2)).toBeNull();
  });

  test("respond jobs draw on the same organization budget as reviews", async () => {
    const firstRespond = await enqueueJob(pool, "respond", { sourceOrgId: 11, n: 1 });
    const secondRespond = await enqueueJob(pool, "respond", { sourceOrgId: 11, n: 2 });
    await enqueueJob(pool, "review", { sourceOrgId: 11, n: 3 });
    const otherOrg = await enqueueJob(pool, "review", { sourceOrgId: 22, n: 4 });

    expect((await claimBudgetedJob(pool, "w1", 2))?.id).toBe(firstRespond);
    expect((await claimBudgetedJob(pool, "w2", 2))?.id).toBe(secondRespond);
    expect((await claimBudgetedJob(pool, "w3", 2))?.id).toBe(otherOrg);
  });

  test("work without an organization stays claimable past the cap", async () => {
    await enqueueJob(pool, "review", { sourceOrgId: 11, n: 1 });
    await enqueueJob(pool, "review", { sourceOrgId: 11, n: 2 });
    await enqueueJob(pool, "review", { sourceOrgId: 11, n: 3 });
    const unattributed = await enqueueJob(pool, "review", { n: 4 });
    const acknowledgement = await enqueueJob(pool, "github-reaction", {
      sourceOrgId: 11,
      sourceDeliveryId: "capped-org-reaction",
    });

    await claimBudgetedJob(pool, "w1", 2);
    await claimBudgetedJob(pool, "w2", 2);

    // Acknowledgement work is cheap and ordered ahead of reviews, so it is
    // claimed first even though its organization already holds the budget.
    const reaction = await claimJobWithCapabilities(
      pool,
      "w3",
      [...TEST_JOB_KINDS, "github-reaction"],
      { perOrganizationConcurrency: 2 },
    );
    expect(reaction?.id).toBe(acknowledgement);
    expect((await claimBudgetedJob(pool, "w4", 2))?.id).toBe(unattributed);
  });

  test("a claim held back only by the cap reports itself as deferred", async () => {
    await enqueueJob(pool, "review", { sourceOrgId: 11, n: 1 });
    await enqueueJob(pool, "review", { sourceOrgId: 11, n: 2 });
    await enqueueJob(pool, "review", { sourceOrgId: 11, n: 3 });

    expect((await claimNextJob(pool, "w1", TEST_JOB_KINDS, capped)).status).toBe("claimed");
    expect((await claimNextJob(pool, "w2", TEST_JOB_KINDS, capped)).status).toBe("claimed");

    // Ready work exists; only the cap is holding it. A caller that reads this
    // as an empty queue backs off toward the idle ceiling and leaves the
    // backlog sitting there after a slot frees.
    expect((await claimNextJob(pool, "w3", TEST_JOB_KINDS, capped)).status).toBe("deferred");
  });

  test("classifies a capped claim from one snapshot while a slot is released", async () => {
    await enqueueJob(pool, "review", { sourceOrgId: 11, n: 1 });
    await enqueueJob(pool, "review", { sourceOrgId: 11, n: 2 });
    const waiting = await enqueueJob(pool, "review", { sourceOrgId: 11, n: 3 });

    const first = await claimNextJob(pool, "w1", TEST_JOB_KINDS, capped);
    expect(first.status).toBe("claimed");
    expect((await claimNextJob(pool, "w2", TEST_JOB_KINDS, capped)).status).toBe("claimed");
    if (first.status !== "claimed") throw new Error("first capped claim was not acquired");

    const releaseClient = await pool.connect();
    let releaseCommitted = false;
    try {
      await releaseClient.query("BEGIN");
      await releaseClient.query("UPDATE jobs SET status = 'done' WHERE id = $1", [
        first.job.id,
      ]);

      const snapshotPool = {
        connect: async () => {
          const client = await pool.connect();
          return new Proxy(client, {
            get(target, property) {
              if (property === "query") {
                return async (...args: unknown[]) => {
                  const result = await Reflect.apply(target.query, target, args);
                  const query = args[0];
                  const text =
                    typeof query === "string"
                      ? query
                      : query && typeof query === "object" && "text" in query
                        ? String((query as { text: unknown }).text)
                        : "";
                  if (
                    !releaseCommitted &&
                    text.includes("FROM jobs candidate") &&
                    text.includes("FOR UPDATE SKIP LOCKED")
                  ) {
                    await releaseClient.query("COMMIT");
                    releaseCommitted = true;
                  }
                  return result;
                };
              }
              const value = Reflect.get(target, property, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          }) as PoolClient;
        },
      } as Pool;

      const outcome = await claimNextJob(snapshotPool, "w3", TEST_JOB_KINDS, capped);
      expect(releaseCommitted).toBe(true);
      expect(outcome.status).toBe("deferred");

      const afterRelease = await claimNextJob(pool, "w4", TEST_JOB_KINDS, capped);
      expect(afterRelease.status).toBe("claimed");
      expect(afterRelease.status === "claimed" ? afterRelease.job.id : null).toBe(waiting);
    } finally {
      if (!releaseCommitted) await releaseClient.query("ROLLBACK");
      releaseClient.release();
    }
  });

  test("an empty queue is reported as empty, not deferred", async () => {
    expect((await claimNextJob(pool, "w1", TEST_JOB_KINDS, capped)).status).toBe("empty");

    await enqueueJob(pool, "review", { sourceOrgId: 22, n: 1 });
    await enqueueJob(pool, "review", { sourceOrgId: 11, n: 2 });
    await enqueueJob(pool, "review", { sourceOrgId: 11, n: 3 });
    await enqueueJob(pool, "review", { sourceOrgId: 11, n: 4 });
    for (const worker of ["w1", "w2", "w3"]) {
      expect((await claimNextJob(pool, worker, TEST_JOB_KINDS, capped)).status).toBe("claimed");
    }
    // Organization 11 now holds its two, so its last job is capped rather than
    // absent, even though another organization's work drained cleanly.
    expect((await claimNextJob(pool, "w4", TEST_JOB_KINDS, capped)).status).toBe("deferred");
  });

  test("a null organization in the running set does not block every claim", async () => {
    // `NOT IN` over a subselect containing NULL is NULL for every row, which
    // would silently stop the queue. The subselect excludes them for that
    // reason, and this is the shape that catches it if the guard is dropped.
    // The NULL group only reaches the subselect once it satisfies HAVING, so
    // the cap's worth of unattributed work has to be running for the guard to
    // be under test at all.
    await enqueueJob(pool, "review", { n: 1 });
    await enqueueJob(pool, "review", { n: 2 });
    expect((await claimNextJob(pool, "w1", TEST_JOB_KINDS, capped)).status).toBe("claimed");
    expect((await claimNextJob(pool, "w2", TEST_JOB_KINDS, capped)).status).toBe("claimed");

    const attributed = await enqueueJob(pool, "review", { sourceOrgId: 33, n: 3 });
    const claimed = await claimNextJob(pool, "w3", TEST_JOB_KINDS, capped);
    expect(claimed.status).toBe("claimed");
    expect(claimed.status === "claimed" ? claimed.job.id : null).toBe(attributed);
  });

  test("a cap of zero removes the per-organization limit", async () => {
    const first = await enqueueJob(pool, "review", { sourceOrgId: 11, n: 1 });
    const second = await enqueueJob(pool, "review", { sourceOrgId: 11, n: 2 });
    const third = await enqueueJob(pool, "review", { sourceOrgId: 11, n: 3 });

    expect((await claimBudgetedJob(pool, "w1", 0))?.id).toBe(first);
    expect((await claimBudgetedJob(pool, "w2", 0))?.id).toBe(second);
    expect((await claimBudgetedJob(pool, "w3", 0))?.id).toBe(third);
  });

  test("the configured default admits two running jobs per organization", async () => {
    const first = await enqueueJob(pool, "review", { sourceOrgId: 11, n: 1 });
    const second = await enqueueJob(pool, "review", { sourceOrgId: 11, n: 2 });
    await enqueueJob(pool, "review", { sourceOrgId: 11, n: 3 });
    const otherOrg = await enqueueJob(pool, "review", { sourceOrgId: 22, n: 4 });

    expect((await claimJob(pool, "w1"))?.id).toBe(first);
    expect((await claimJob(pool, "w2"))?.id).toBe(second);
    expect((await claimJob(pool, "w3"))?.id).toBe(otherOrg);
  });

  test("worker shutdown requeues only its claims without consuming attempts", async () => {
    const first = await enqueueJob(pool, "review", { n: 1 });
    const second = await enqueueJob(pool, "review", { n: 2 });
    const sideEffect = await enqueueJob(pool, "respond", { n: 3 });
    const owned = await claimJob(pool, "worker-a#0");
    const foreign = await claimJob(pool, "worker-b#0");
    const ownedSideEffect = await claimJob(pool, "worker-a#1");
    expect(owned?.id).toBe(first);
    expect(foreign?.id).toBe(second);
    expect(ownedSideEffect?.id).toBe(sideEffect);

    expect(
      await requeueJobsOwnedBy(
        pool,
        "worker-a#",
        "worker shutdown interrupted the claim",
        ["review"],
        [first, sideEffect],
      ),
    ).toBe(1);

    const rows = await pool.query<{
      id: string;
      status: string;
      attempts: number;
      locked_by: string | null;
      last_error: string | null;
    }>("SELECT id, status, attempts, locked_by, last_error FROM jobs ORDER BY id");
    expect(rows.rows).toEqual([
      {
        id: String(first),
        status: "queued",
        attempts: 0,
        locked_by: null,
        last_error: "worker shutdown interrupted the claim",
      },
      {
        id: String(second),
        status: "running",
        attempts: 1,
        locked_by: "worker-b#0",
        last_error: null,
      },
      {
        id: String(sideEffect),
        status: "running",
        attempts: 1,
        locked_by: "worker-a#1",
        last_error: null,
      },
    ]);
  });

  test("concurrent review enqueue creates one active job per repository PR head", async () => {
    const payload = {
      installationId: 1,
      githubRepoId: 99,
      repoFullName: "octo/repo",
      prNumber: 42,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
    };
    const results = await Promise.all(
      Array.from({ length: 12 }, () => enqueueReviewJobOnce(pool, payload)),
    );

    expect(results.filter((id) => id !== null)).toHaveLength(1);
    const active = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM jobs
        WHERE kind = 'review' AND status IN ('queued', 'running')
          AND payload->>'repoFullName' = $1
          AND payload->>'prNumber' = $2
          AND payload->>'headSha' = $3`,
      [payload.repoFullName, String(payload.prNumber), payload.headSha],
    );
    expect(Number(active.rows[0]?.count)).toBe(1);

    await pool.query("UPDATE jobs SET status = 'done' WHERE kind = 'review'");
    expect(await enqueueReviewJobOnce(pool, payload)).not.toBeNull();
  });

  for (const pending of [false, true]) {
    test(`enqueue follows a concurrent retry with ${pending ? "one" : "no"} pending edit`, async () => {
      const initial = {
        installationId: 1, githubRepoId: 99, repoFullName: "octo/retry",
        prNumber: 42, headSha: "a".repeat(40), baseSha: "b".repeat(40),
      };
      const id = await enqueueReviewJobOnce(pool, initial);
      const job = await claimJob(pool, "worker");
      if (id === null || !job) throw new Error("expected a claimed review job");
      expect(job.id).toBe(id);
      if (pending) await enqueueReviewJobOnce(pool, { ...initial, sourceDeliveryId: "earlier" });

      const worker = await pool.connect();
      let enqueue: Promise<number | null> | undefined;
      let committed = false;
      try {
        await worker.query("BEGIN");
        await worker.query("SELECT id FROM jobs WHERE id = $1 FOR UPDATE", [id]);
        enqueue = enqueueReviewJobOnce(pool, { ...initial, sourceDeliveryId: "latest", forceFullReview: true });
        // Observe early rejection while waiting for the lock. Await the result below.
        void enqueue.catch(() => undefined);
        // Wait for enqueue to reach this row before the retry takes the trigger lock.
        const deadline = Date.now() + 3000;
        while (true) {
          const blocked = await worker.query(
            "SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
          );
          if (blocked.rowCount) break;
          if (Date.now() >= deadline) throw new Error("enqueue did not wait for the running job");
          await Bun.sleep(10);
        }
        const result = await failJob(worker as unknown as Pool, job, "temporary failure");
        expect(result).toBe(pending ? "coalesced" : "retried");
        await worker.query("COMMIT");
        committed = true;
      } finally {
        try {
          if (!committed) await worker.query("ROLLBACK");
        } finally {
          worker.release();
          await enqueue;
        }
      }

      const active = await pool.query("SELECT id, attempts, payload FROM jobs WHERE status = 'queued'");
      expect(active.rows).toHaveLength(1);
      expect(await enqueue).toBe(Number(active.rows[0].id));
      expect(active.rows[0].attempts).toBe(pending ? 0 : 1);
      expect(active.rows[0].payload).toEqual({ ...initial, sourceDeliveryId: "latest", forceFullReview: true });
    });
  }

  test("rejects an invalid review repository identity before enqueue", async () => {
    await expect(
      enqueueReviewJobOnce(pool, {
        installationId: 1,
        githubRepoId: undefined as unknown as number,
        repoFullName: "octo/repo",
        prNumber: 42,
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
      }),
    ).rejects.toThrow("review job requires a positive GitHub repository ID");
  });

  test("same-head queued reviews retain newest metadata and sticky full-review intent", async () => {
    const initial = {
      installationId: 1,
      githubRepoId: 99,
      repoFullName: "octo/queued-upgrade",
      prNumber: 42,
      headSha: "a".repeat(40),
      baseSha: "old-base",
      sourceDeliveryId: "initial",
      trigger: {
        source: "automatic_pull_request" as const,
        webhookDeliveryId: "initial",
        webhookEvent: "pull_request" as const,
      },
    };
    const id = await enqueueReviewJobOnce(pool, initial);
    expect(id).not.toBeNull();
    if (id === null) throw new Error("initial review job was not retained");

    expect(
      await enqueueReviewJobOnce(pool, {
        ...initial,
        sourceDeliveryId: "requested",
        forceFullReview: true,
        trigger: {
          source: "requested_review",
          webhookDeliveryId: "requested",
          webhookEvent: "issue_comment",
          sourceCommentId: 987,
        },
      }),
    ).toBe(id);
    expect(
      await enqueueReviewJobOnce(pool, {
        ...initial,
        sourceDeliveryId: "newest",
        trigger: {
          source: "automatic_pull_request",
          webhookDeliveryId: "newest",
          webhookEvent: "pull_request",
          webhookAction: "edited",
        },
      }),
    ).toBe(id);

    const row = await pool.query<{ payload: Record<string, unknown> }>(
      "SELECT payload FROM jobs WHERE id = $1",
      [id],
    );
    expect(row.rows[0]?.payload).toMatchObject({
      baseSha: "old-base",
      sourceDeliveryId: "newest",
      forceFullReview: true,
      trigger: {
        source: "requested_review",
        webhookDeliveryId: "requested",
        sourceCommentId: 987,
      },
    });
  });

  test("same-head requests during a running review produce one retained rerun", async () => {
    const initial = {
      installationId: 1,
      githubRepoId: 99,
      repoFullName: "octo/running-upgrade",
      prNumber: 43,
      headSha: "c".repeat(40),
      baseSha: "base",
      sourceDeliveryId: "initial",
    };
    const id = await enqueueReviewJobOnce(pool, initial);
    if (id === null) throw new Error("initial review job was not retained");
    const running = await claimJob(pool, "running-worker");
    expect(running?.id).toBe(id);

    const requested = {
      ...initial,
      baseSha: "new-base",
      sourceDeliveryId: "requested",
      forceFullReview: true,
      trigger: {
        source: "requested_review" as const,
        webhookDeliveryId: "requested",
        webhookEvent: "issue_comment" as const,
        sourceCommentId: 988,
      },
    };
    const retained = await Promise.all(
      Array.from({ length: 12 }, () => enqueueReviewJobOnce(pool, requested)),
    );
    expect(retained.filter((result) => result !== null)).toEqual([id]);

    expect(await completeJob(pool, running!)).toBe("coalesced");
    const rerun = await claimJob(pool, "rerun-worker");
    expect(rerun).toMatchObject({
      attempts: 1,
      payload: {
        baseSha: "new-base",
        sourceDeliveryId: "requested",
        forceFullReview: true,
      },
    });
    expect(rerun?.id).not.toBe(id);
    expect(await completeJob(pool, rerun!)).toBe("done");
    expect(await claimJob(pool, "extra-worker")).toBeNull();
  });

  test("a terminal failure promotes its retained review", async () => {
    const initial = {
      installationId: 1,
      githubRepoId: 99,
      repoFullName: "octo/failed-upgrade",
      prNumber: 44,
      headSha: "d".repeat(40),
      baseSha: "base",
    };
    const id = await enqueueReviewJobOnce(pool, initial);
    if (id === null) throw new Error("initial review job was not retained");
    await pool.query("UPDATE jobs SET max_attempts = 7 WHERE id = $1", [id]);
    const running = await claimJob(pool, "failing-worker");
    await enqueueReviewJobOnce(pool, {
      ...initial,
      forceFullReview: true,
      sourceDeliveryId: "edited",
    });

    expect(
      await failJob(pool, running!, "permanent failure", {
        permanent: true,
        failureFollowup: {
          kind: "respond-failure-comment",
          payload: { respondJobId: running!.id },
          maxAttempts: 5,
        },
      }),
    ).toBe("coalesced");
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
    expect(row.rows[0]).toMatchObject({
      status: "queued",
      attempts: 0,
      max_attempts: 7,
      last_error: null,
      payload: { forceFullReview: true, sourceDeliveryId: "edited" },
    });
    const failed = await pool.query<{ status: string; last_error: string | null }>(
      "SELECT status, last_error FROM jobs WHERE id = $1",
      [id],
    );
    expect(failed.rows[0]).toEqual({
      status: "failed",
      last_error: "permanent failure",
    });
    expect(
      await pool.query("SELECT 1 FROM jobs WHERE kind = 'respond-failure-comment'"),
    ).toHaveProperty("rowCount", 0);
  });

  test("a transient failure records the old attempt before promoting retained intent", async () => {
    const initial = {
      installationId: 1,
      githubRepoId: 99,
      repoFullName: "octo/transient-upgrade",
      prNumber: 45,
      headSha: "e".repeat(40),
      baseSha: "base",
    };
    const id = await enqueueReviewJobOnce(pool, initial);
    if (id === null) throw new Error("initial review job was not retained");
    const running = await claimJob(pool, "transient-worker");
    await enqueueReviewJobOnce(pool, {
      ...initial,
      forceFullReview: true,
      sourceDeliveryId: "requested",
    });

    expect(await failJob(pool, running!, "provider unavailable")).toBe("coalesced");
    const rows = await pool.query<{
      id: string;
      status: string;
      attempts: number;
      max_attempts: number;
      last_error: string | null;
    }>(
      `SELECT id, status, attempts, max_attempts, last_error
         FROM jobs
        WHERE kind = 'review'
        ORDER BY id`,
    );
    expect(rows.rows).toEqual([
      {
        id: String(id),
        status: "failed",
        attempts: 1,
        max_attempts: 3,
        last_error: "provider unavailable",
      },
      {
        id: expect.any(String),
        status: "queued",
        attempts: 0,
        max_attempts: 3,
        last_error: null,
      },
    ]);
    expect(rows.rows[1]?.id).not.toBe(String(id));
  });

  test("a queued base retarget creates a fresh immutable publication identity", async () => {
    const initial = {
      installationId: 1,
      githubRepoId: 99,
      repoFullName: "octo/base-retarget",
      prNumber: 46,
      headSha: "f".repeat(40),
      baseSha: "old-base",
    };
    const initialId = await enqueueReviewJobOnce(pool, initial);
    if (initialId === null) throw new Error("initial review job was not retained");

    const replacementId = await enqueueReviewJobOnce(pool, {
      ...initial,
      baseSha: "new-base",
      forceFullReview: true,
      sourceDeliveryId: "base-retarget",
    });
    expect(replacementId).not.toBeNull();
    expect(replacementId).not.toBe(initialId);
    const rows = await pool.query<{
      id: string;
      status: string;
      base_sha: string;
    }>(
      `SELECT id, status, payload->>'baseSha' AS base_sha
         FROM jobs
        WHERE kind = 'review'
        ORDER BY id`,
    );
    expect(rows.rows).toEqual([
      { id: String(initialId), status: "done", base_sha: "old-base" },
      { id: String(replacementId), status: "queued", base_sha: "new-base" },
    ]);
  });

  test("jobs scheduled in the future are not claimed", async () => {
    await enqueueJob(pool, "review", { n: 1 }, { runAfter: new Date(Date.now() + 60_000) });
    expect(await claimJob(pool, "w")).toBeNull();
    expect(await queueDepth(pool)).toBe(1);
  });

  for (const scenario of ["primary", "secondary", "retry-after", "permission"] as const) {
    test(`GitHub rate-limit ${scenario} response reaches PostgreSQL run_after`, async () => {
      const originalFetch = globalThis.fetch;
      const before = Date.now();
      const reset = Math.floor(before / 1000) + 600;
      const headers: Record<string, string> = scenario === "primary"
        ? { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }
        : scenario === "retry-after" ? { "retry-after": "180" } : {};
      globalThis.fetch = (async () => new Response("synthetic rejection", {
        status: scenario === "secondary" || scenario === "retry-after" ? 429 : 403, headers,
      })) as unknown as typeof fetch;
      let error: GitHubHttpError;
      try {
        error = await createCheckRun(crypto.randomUUID(), "octo/repo", "postil/review", "a".repeat(40), {
          externalId: "postil:synthetic:review",
        }).catch((error: unknown) => error) as GitHubHttpError;
      } finally { globalThis.fetch = originalFetch; }
      expect(error).toBeInstanceOf(GitHubHttpError);
      await enqueueJob(pool, "review", { installationId: 1 });
      const job = (await claimJob(pool, "rate-worker"))!;
      expect(await failJob(pool, job, error.message, { retryAt: error.retryAt })).toBe("retried");
      const row = (await pool.query("SELECT run_after, attempts, status FROM jobs WHERE id = $1", [job.id])).rows[0];
      const minimum = scenario === "primary" ? reset * 1000 + 1000
        : before + (scenario === "secondary" ? 60_000 : scenario === "retry-after" ? 181_000 : 30_000);
      expect(row.run_after.getTime()).toBeGreaterThanOrEqual(minimum);
      expect(row).toMatchObject({ attempts: 1, status: "queued" });
      expect(await claimJob(pool, "early-worker")).toBeNull();
    });
  }

  for (const deadline of ["absent", "invalid", "past", "short"] as const) {
    test(`GitHub rate-limit ${deadline} deadline preserves finite backoff and exhaustion`, async () => {
      await enqueueJob(pool, "review", { installationId: 1 });
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const job = (await claimJob(pool, "rate-worker"))!;
        expect(job.attempts).toBe(attempt);
        const retryAt = deadline === "absent" ? undefined : new Date(
          deadline === "invalid" ? NaN : Date.now() + (deadline === "past" ? -60_000 : 1_000),
        );
        const before = Date.now();
        expect(await failJob(pool, job, "synthetic", { retryAt })).toBe(attempt === 3 ? "failed" : "retried");
        const row = (await pool.query("SELECT status, attempts, run_after FROM jobs WHERE id = $1", [job.id])).rows[0];
        expect(row.attempts).toBe(attempt);
        expect(row.run_after.getTime()).toBeGreaterThanOrEqual(before + (attempt === 3 ? 0 : backoffMs(attempt)));
        expect(row.run_after.getTime()).toBeLessThanOrEqual(Date.now() + (attempt === 3 ? 0 : backoffMs(attempt)));
        expect(await claimJob(pool, "early-worker")).toBeNull();
        if (attempt < 3) await pool.query("UPDATE jobs SET run_after = now() WHERE id = $1", [job.id]);
      }
    });
  }

  test("GitHub rate-limit future deadline cannot extend attempts or override permanent failure", async () => {
    for (const permanent of [false, true]) {
      await enqueueJob(pool, "review", { installationId: 1 }, { maxAttempts: permanent ? 3 : 1 });
      const job = (await claimJob(pool, "rate-worker"))!;
      expect(await failJob(pool, job, "synthetic", { permanent, retryAt: new Date(Date.now() + 600_000) })).toBe("failed");
      expect((await pool.query("SELECT status, attempts FROM jobs WHERE id = $1", [job.id])).rows[0])
        .toEqual({ status: "failed", attempts: 1 });
    }
  });

  test("GitHub rate-limit stale claim cannot defer or promote another owner's job", async () => {
    const initial = { installationId: 1, githubRepoId: 99, repoFullName: "octo/rate-stale", prNumber: 41, headSha: "a".repeat(40), baseSha: "base" };
    const id = await enqueueReviewJobOnce(pool, initial);
    const old = (await claimJob(pool, "old-worker"))!;
    await enqueueReviewJobOnce(pool, { ...initial, forceFullReview: true });
    await pool.query("UPDATE jobs SET locked_by = 'new-worker', attempts = 2 WHERE id = $1", [id]);
    const before = (await pool.query("SELECT * FROM jobs WHERE id = $1", [id])).rows[0];
    expect(await failJob(pool, old, "late quota error", { retryAt: new Date(Date.now() + 600_000) })).toBe("lost");
    expect(await failJob(pool, old, "late terminal quota error", { permanent: true, retryAt: new Date(Date.now() + 600_000) })).toBe("lost");
    expect((await pool.query("SELECT * FROM jobs WHERE id = $1", [id])).rows[0]).toEqual(before);
    expect((await pool.query("SELECT count(*)::int AS count FROM jobs")).rows[0].count).toBe(1);
  });

  for (const mode of ["transient", "exhausted", "permanent-followup"] as const) {
    for (const installationId of [1, 2]) {
      test(`GitHub rate-limit ${mode} successor installation ${installationId} preserves admission and failed identity`, async () => {
        const initial = { installationId: 1, githubRepoId: 99, repoFullName: "octo/rate-successor", prNumber: 42, headSha: "b".repeat(40), baseSha: "base" };
        const id = await enqueueReviewJobOnce(pool, initial);
        if (mode === "exhausted") await pool.query("UPDATE jobs SET max_attempts = 1 WHERE id = $1", [id]);
        const job = (await claimJob(pool, "rate-worker"))!;
        await enqueueReviewJobOnce(pool, { ...initial, installationId, forceFullReview: true, sourceDeliveryId: "retained" });
        const retryAt = new Date(Date.now() + 600_000);
        expect(await failJob(pool, job, "synthetic quota error", {
          retryAt, permanent: mode === "permanent-followup",
          ...(mode === "permanent-followup" ? { failureFollowup: {
            kind: "respond-failure-comment" as const, payload: { respondJobId: id }, maxAttempts: 5,
          } } : {}),
        })).toBe("coalesced");
        const rows = (await pool.query("SELECT id, status, attempts, max_attempts, payload, run_after, last_error FROM jobs ORDER BY id")).rows;
        expect(rows).toHaveLength(2);
        expect(rows[0]).toMatchObject({ id: String(id), status: "failed", attempts: 1, last_error: "synthetic quota error", payload: initial });
        expect(rows[1]).toMatchObject({ status: "queued", attempts: 0, max_attempts: job.maxAttempts, last_error: null,
          payload: { ...initial, installationId, forceFullReview: true, sourceDeliveryId: "retained" } });
        expect(rows[1].id).not.toBe(String(id));
        if (installationId === 1) {
          expect(rows[1].run_after.getTime()).toBeGreaterThanOrEqual(retryAt.getTime());
          expect(await claimJob(pool, "early-worker")).toBeNull();
        } else expect((await claimJob(pool, "successor-worker"))?.id).toBe(Number(rows[1].id));
      });
    }
  }

  for (const withDeadline of [false, true]) {
    test(`GitHub rate-limit retained successor ${withDeadline ? "short deadline keeps backoff" : "without deadline stays immediately admissible"}`, async () => {
      const initial = { installationId: 1, githubRepoId: 99, repoFullName: "octo/rate-backoff", prNumber: 43, headSha: "c".repeat(40), baseSha: "base" };
      await enqueueReviewJobOnce(pool, initial);
      const job = (await claimJob(pool, "rate-worker"))!;
      await enqueueReviewJobOnce(pool, { ...initial, forceFullReview: true });
      const before = Date.now();
      expect(await failJob(pool, job, "synthetic", withDeadline ? { retryAt: new Date(before + 1_000) } : {})).toBe("coalesced");
      const row = (await pool.query("SELECT run_after FROM jobs WHERE status = 'queued'")).rows[0];
      if (withDeadline) {
        expect(row.run_after.getTime()).toBeGreaterThanOrEqual(before + backoffMs(1));
        expect(await claimJob(pool, "early-worker")).toBeNull();
      } else expect(await claimJob(pool, "successor-worker")).not.toBeNull();
    });
  }

  for (const enabled of [true, false]) {
    test(`GitHub rate-limit retained feedback input obeys ${enabled ? "enabled" : "disabled"} admission`, async () => {
      const prior = (await pool.query("SELECT mode FROM review_feedback_control WHERE id = 1")).rows[0].mode;
      try {
        await pool.query("UPDATE review_feedback_control SET mode = 'enabled' WHERE id = 1");
        const initial = { installationId: 1, sourceOrgId: 1, githubRepoId: 99, repoFullName: enabled ? "octo/rate-feedback-enabled" : "octo/rate-feedback-disabled", prNumber: enabled ? 44 : 45, headSha: "d".repeat(40), baseSha: "base" };
        const id = await enqueueReviewJobOnce(pool, initial);
        const job = (await claimJob(pool, "rate-worker"))!;
        expect(await enqueueReviewJobOnce(pool, { ...initial, forceFullReview: true,
          reviewFeedback: { version: 1, repository: initial.repoFullName, prNumber: initial.prNumber, headSha: initial.headSha, threads: [] },
        })).toBe(id);
        const payload = (await pool.query("SELECT payload FROM jobs WHERE id = $1", [id])).rows[0].payload;
        if (!enabled) await pool.query("UPDATE review_feedback_control SET mode = 'disabled' WHERE id = 1");
        const retryAt = new Date(Date.now() + 600_000);
        expect(await failJob(pool, job, "synthetic quota", { retryAt })).toBe(enabled ? "coalesced" : "retried");
        const original = (await pool.query("SELECT payload, status, attempts FROM jobs WHERE id = $1", [id])).rows[0];
        expect(original).toMatchObject({ payload, status: enabled ? "failed" : "queued", attempts: 1 });
        const queued = (await pool.query("SELECT kind, run_after FROM jobs WHERE status = 'queued'")).rows;
        expect(queued).toHaveLength(1);
        expect(queued[0].kind).toBe(enabled ? "review-feedback" : "review");
        expect(queued[0].run_after.getTime()).toBeGreaterThanOrEqual(retryAt.getTime());
      } finally { await pool.query("UPDATE review_feedback_control SET mode = $1 WHERE id = 1", [prior]); }
    });
  }

  for (let seed = 1; seed <= 40; seed += 1) {
    test(`GitHub rate-limit generated ownership history seed ${seed}`, async () => {
      let state = Math.imul(seed, 0x9e3779b1) >>> 0;
      const next = (limit: number) => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 0x1_0000_0000 * limit);
      };
      const initial = { installationId: 17, githubRepoId: 99, repoFullName: "octo/generated-rate", prNumber: seed, headSha: "e".repeat(40), baseSha: "base" };
      const id = await enqueueReviewJobOnce(pool, initial);
      if (id === null) throw new Error("generated review was not admitted");
      const loseClaim = next(3) === 0;
      await pool.query("UPDATE jobs SET attempts = $2 WHERE id = $1", [id, next(loseClaim ? 2 : 3)]);
      const originalClaim = (await claimJob(pool, "first-generated-owner"))!;
      let claim = originalClaim;
      if (loseClaim) {
        await requeueJobsOwnedBy(pool, "first-generated-owner", "synthetic shutdown", ["review"], [id]);
        claim = (await claimJob(pool, "second-generated-owner"))!;
      }
      const coalesce = next(2) === 0;
      const installationId = next(2) === 0 ? initial.installationId : 23;
      if (coalesce) await enqueueReviewJobOnce(pool, { ...initial, installationId, forceFullReview: true, sourceDeliveryId: `generated-${seed}` });
      const permanent = next(4) === 0;
      const deadlineKind = next(5);
      const deadline = deadlineKind === 0 ? undefined : new Date(deadlineKind === 1 ? NaN : Date.now() + (deadlineKind === 2 ? -next(60_000) : deadlineKind === 3 ? next(2_000) : 120_000 + next(480_000)));
      const snapshot = await pool.query("SELECT * FROM jobs ORDER BY id");
      if (loseClaim) {
        expect(await failJob(pool, originalClaim, "stale generated failure", { retryAt: deadline, permanent })).toBe("lost");
        expect((await pool.query("SELECT * FROM jobs ORDER BY id")).rows).toEqual(snapshot.rows);
      }
      const before = Date.now();
      const outcome = await failJob(pool, claim, "current generated failure", { retryAt: deadline, permanent });
      const expected = coalesce ? "coalesced" : permanent || claim.attempts >= claim.maxAttempts ? "failed" : "retried";
      expect(outcome).toBe(expected);
      const rows = (await pool.query("SELECT id, status, attempts, max_attempts, payload, run_after, locked_by FROM jobs ORDER BY id")).rows;
      expect(rows).toHaveLength(coalesce ? 2 : 1);
      expect(rows[0].attempts).toBe(claim.attempts);
      expect(rows[0].locked_by).toBeNull();
      expect(rows[0].status).toBe(expected === "retried" ? "queued" : "failed");
      const queued = rows.find(row => row.status === "queued");
      if (!queued) return;
      if (coalesce) {
        expect(queued.attempts).toBe(0);
        expect(queued.max_attempts).toBe(claim.maxAttempts);
        expect(queued.payload.installationId).toBe(installationId);
        expect(rows[0].payload).toMatchObject(initial);
        expect(rows[0].payload.sourceDeliveryId).toBeUndefined();
      }
      const hasDeadline = deadline !== undefined && Number.isFinite(deadline.getTime());
      const inheritsDeadline = !coalesce || installationId === initial.installationId;
      if (!coalesce || hasDeadline && inheritsDeadline) {
        const lower = Math.max(before + backoffMs(claim.attempts), hasDeadline && inheritsDeadline ? deadline!.getTime() : 0);
        const upper = Math.max(Date.now() + backoffMs(claim.attempts), hasDeadline && inheritsDeadline ? deadline!.getTime() + 1000 : 0);
        expect(queued.run_after.getTime()).toBeGreaterThanOrEqual(lower);
        expect(queued.run_after.getTime()).toBeLessThanOrEqual(upper);
        expect(await claimJob(pool, "too-early-generated-owner")).toBeNull();
      } else {
        expect((await claimJob(pool, "immediate-generated-successor"))?.id).toBe(Number(queued.id));
      }
    });
  }

  test("GitHub rate-limit spreads a shared reset within one second", async () => {
    const deadline = new Date(Date.now() + 600_000);
    const originalDeadline = deadline.getTime();
    const times = [];
    for (let i = 0; i < 8; i += 1) {
      const id = await enqueueJob(pool, "review", { installationId: 17 });
      const job = (await claimJob(pool, `spread-worker-${i}`))!;
      expect(await failJob(pool, job, "shared quota reset", { retryAt: deadline })).toBe("retried");
      const row = (await pool.query("SELECT run_after FROM jobs WHERE id = $1", [id])).rows[0];
      times.push(row.run_after.getTime());
    }
    expect(new Set(times).size).toBeGreaterThan(1);
    expect(Math.min(...times)).toBeGreaterThanOrEqual(deadline.getTime());
    expect(Math.max(...times)).toBeLessThanOrEqual(deadline.getTime() + 1000);
    expect(deadline.getTime()).toBe(originalDeadline);
    expect(await claimJob(pool, "early-shared-reset")).toBeNull();
  });

  test("failJob requeues with backoff until attempts are exhausted", async () => {
    await enqueueJob(pool, "review", { n: 1 }, { maxAttempts: 2 });

    const firstTry = await claimJob(pool, "w");
    expect(firstTry?.attempts).toBe(1);
    expect(await failJob(pool, firstTry!, "boom 1")).toBe("retried");

    let row = await pool.query("SELECT status, run_after > now() AS deferred, last_error FROM jobs");
    expect(row.rows[0].status).toBe("queued");
    expect(row.rows[0].deferred).toBe(true);
    expect(row.rows[0].last_error).toBe("boom 1");

    // Not claimable until the backoff elapses; pull it forward manually.
    expect(await claimJob(pool, "w")).toBeNull();
    await pool.query("UPDATE jobs SET run_after = now()");

    const secondTry = await claimJob(pool, "w");
    expect(secondTry?.attempts).toBe(2);
    const failedAfter = new Date();
    expect(await failJob(pool, secondTry!, "boom 2")).toBe("failed");

    row = await pool.query("SELECT status, run_after FROM jobs");
    expect(row.rows[0].status).toBe("failed");
    expect(new Date(row.rows[0].run_after).getTime()).toBeGreaterThanOrEqual(
      failedAfter.getTime(),
    );
    expect(await claimJob(pool, "w")).toBeNull();
  });

  test("failJob refunds the attempt only while waiting for a future reset", async () => {
    for (const [options, attempts] of [
      [{ retryAt: new Date(Date.now() + 600_000), preserveAttempts: true }, 0],
      [{ retryAt: new Date(Date.now() + 600_000) }, 1],
      [{ retryAt: new Date(Date.now() - 60_000), preserveAttempts: true }, 1],
      [{ preserveAttempts: true }, 1],
    ] as const) {
      await pool.query("DELETE FROM jobs WHERE kind = 'finding-feedback-reconciliation'");
      await enqueueJob(pool, "finding-feedback-reconciliation", { findingPublicationId: 7 }, { maxAttempts: 3 });
      const job = (await claimJobWithCapabilities(pool, "w", ["finding-feedback-reconciliation"]))!;
      expect(job.attempts).toBe(1);
      const before = Date.now();
      expect(await failJob(pool, job, "API rate limit exceeded", options)).toBe("retried");
      const row = (await pool.query("SELECT status, attempts, run_after FROM jobs")).rows[0];
      expect(row).toMatchObject({ status: "queued", attempts });
      const earliest = "retryAt" in options && options.retryAt
        ? Math.max(before, options.retryAt.getTime())
        : before;
      expect(new Date(row.run_after).getTime()).toBeGreaterThanOrEqual(earliest);
    }
  });

  test("failJob atomically enqueues its terminal follow-up", async () => {
    const payload = {
      installationId: 42,
      repoFullName: "octo/repo",
      number: 7,
      isPr: true,
      comment: "@postil explain",
    };
    await enqueueJob(pool, "respond", payload, { maxAttempts: 1 });
    const job = await claimJob(pool, "w");

    expect(
      await failJob(pool, job!, "provider request failed", {
        failureFollowup: {
          kind: "respond-failure-comment",
          payload: { ...payload, respondJobId: job!.id },
          maxAttempts: 5,
        },
      }),
    ).toBe("failed");

    const rows = await pool.query<{
      kind: string;
      status: string;
      payload: Record<string, unknown>;
    }>("SELECT kind, status, payload FROM jobs ORDER BY id");
    expect(rows.rows).toEqual([
      { kind: "respond", status: "failed", payload },
      {
        kind: "respond-failure-comment",
        status: "queued",
        payload: { ...payload, respondJobId: job!.id },
      },
    ]);
  });

  test("failJob {permanent} fails immediately without consuming remaining attempts", async () => {
    // A deterministic error (broken CA store, missing binary) must not burn the
    // retry budget: the very first attempt goes straight to `failed`.
    await enqueueJob(pool, "review", { n: 1 }, { maxAttempts: 3 });

    const job = await claimJob(pool, "w");
    expect(job?.attempts).toBe(1);
    expect(job?.maxAttempts).toBe(3);

    // attempts (1) < maxAttempts (3): the default path would requeue. The
    // permanent flag overrides that and performs the running -> failed flip.
    const outcome = await failJob(
      pool,
      job!,
      "No CA certificates were loaded from the system",
      { permanent: true },
    );
    expect(outcome).toBe("failed");

    const row = await pool.query("SELECT status, attempts, last_error FROM jobs WHERE id = $1", [
      job!.id,
    ]);
    expect(row.rows[0].status).toBe("failed");
    // Only the one attempt was consumed; the other two were skipped.
    expect(row.rows[0].attempts).toBe(1);
    expect(row.rows[0].last_error).toContain("No CA certificates");
    expect(await claimJob(pool, "w")).toBeNull();
  });

  test("durable reconciliation requeues after its ordinary retry budget", async () => {
    await enqueueJob(pool, "review", { reconcile: true }, { maxAttempts: 1 });
    const job = await claimJob(pool, "reconciler");
    expect(job?.attempts).toBe(1);

    expect(
      await retryJobIndefinitely(pool, job!, "GitHub unavailable"),
    ).toBe("retried");
    const row = await pool.query(
      "SELECT status, max_attempts, last_error FROM jobs WHERE id = $1",
      [job!.id],
    );
    expect(row.rows[0]).toMatchObject({
      status: "queued",
      max_attempts: 1,
      last_error: "GitHub unavailable",
    });
  });

  test("durable reconciliation keeps requeuing within its budget despite exhausted attempts", async () => {
    // Production showed attempts=10 and attempts=28 against max_attempts=3:
    // indefinite reconciliation must never consult attempts. Wall clock is
    // the only thing that can end it.
    const id = await enqueueJob(pool, "review", { reconcile: true }, { maxAttempts: 1 });
    const job = await claimJob(pool, "reconciler");
    expect(job?.attempts).toBe(1);

    expect(
      await retryJobIndefinitely(
        pool,
        { ...job!, attempts: 10 },
        "GitHub unavailable",
        60 * 60 * 1000,
      ),
    ).toBe("retried");
    const row = await pool.query(
      "SELECT status, max_attempts FROM jobs WHERE id = $1",
      [id],
    );
    expect(row.rows[0]).toMatchObject({ status: "queued", max_attempts: 1 });
  });

  test("durable reconciliation fails permanently once its wall-clock budget is exceeded", async () => {
    const id = await enqueueJob(pool, "review", { reconcile: true }, { maxAttempts: 1 });
    await pool.query(
      "UPDATE jobs SET created_at = now() - interval '2 hours' WHERE id = $1",
      [id],
    );
    const job = await claimJob(pool, "reconciler");

    expect(
      await retryJobIndefinitely(pool, job!, "GitHub unavailable", 60 * 60 * 1000),
    ).toBe("exhausted");
    const row = await pool.query(
      "SELECT status, last_error FROM jobs WHERE id = $1",
      [id],
    );
    expect(row.rows[0].status).toBe("failed");
    expect(row.rows[0].last_error).toContain("reconciliation budget");
    // A permanently exhausted job never comes back for another attempt.
    expect(await claimJob(pool, "reconciler")).toBeNull();
  });

  test("review publication reconciliation receives a fresh lifecycle budget", async () => {
    const id = await enqueueJob(pool, "review", { reconcile: true }, { maxAttempts: 1 });
    await pool.query(
      "UPDATE jobs SET created_at = now() - interval '2 hours' WHERE id = $1",
      [id],
    );
    const job = await claimJob(pool, "reconciler");

    expect(
      await retryJobIndefinitely(pool, job!, "GitHub unavailable", {
        budgetMs: 60 * 60 * 1000,
        startedAt: new Date(),
      }),
    ).toBe("retried");
    const row = await pool.query("SELECT status FROM jobs WHERE id = $1", [id]);
    expect(row.rows[0].status).toBe("queued");
  });

  test("failJob {permanent} on an already-failed job returns 'lost' (single-post guard holds)", async () => {
    // The conditional running -> failed UPDATE is shared with the exhausted
    // path, so the permanent path also yields exactly one "failed" winner.
    await enqueueJob(pool, "respond", { n: 1 }, { maxAttempts: 3 });
    const job = await claimJob(pool, "w");

    expect(await failJob(pool, job!, "builder error", { permanent: true })).toBe("failed");
    expect(await failJob(pool, job!, "builder error", { permanent: true })).toBe("lost");

    const row = await pool.query("SELECT status FROM jobs WHERE id = $1", [job!.id]);
    expect(row.rows[0].status).toBe("failed");
  });

  test("a second failJob on an already-failed job returns 'lost' (single-post guard)", async () => {
    // The runner and the watchdog can both reach the final-fail path for the
    // same job. Only the call that performs the `running` -> `failed`
    // transition returns "failed" and owns the user-facing reply; a later
    // call sees the row already failed and returns "lost", so the reply is
    // posted at most once.
    await enqueueJob(pool, "respond", { n: 1 }, { maxAttempts: 1 });
    const job = await claimJob(pool, "w");
    expect(job?.attempts).toBe(1);

    expect(await failJob(pool, job!, "boom")).toBe("failed");
    let row = await pool.query("SELECT status FROM jobs WHERE id = $1", [job!.id]);
    expect(row.rows[0].status).toBe("failed");

    // Replaying the same final-fail (e.g. the other path) does not re-transition.
    expect(await failJob(pool, job!, "boom again")).toBe("lost");
    row = await pool.query("SELECT status FROM jobs WHERE id = $1", [job!.id]);
    expect(row.rows[0].status).toBe("failed");
  });

  test("failJob retry does not resurrect a job another worker re-claimed (returns 'lost')", async () => {
    // H1 race: worker W claims J; the job stalls past the watchdog deadline;
    // the watchdog requeues J; worker W2 re-claims and is now running J; then
    // W's late transient error reaches failJob's retry branch. Without the
    // `status='running' AND locked_by=$owner` guard, W would reset the running
    // row back to 'queued' and a third worker could run J concurrently with W2.
    // With the guard, W's retry matches 0 rows (W2 holds the lock under a new
    // attempt) and returns "lost", leaving W2's claim intact.
    await enqueueJob(pool, "review", { n: 1 }, { maxAttempts: 3 });

    const w1 = await claimJob(pool, "w1");
    expect(w1?.attempts).toBe(1);

    // Simulate the watchdog requeue: status back to 'queued', lock cleared.
    await pool.query(
      "UPDATE jobs SET status = 'queued', locked_at = NULL, locked_by = NULL, run_after = now() WHERE id = $1",
      [w1!.id],
    );

    // Worker W2 re-claims the same row; it is now 'running' under W2 (attempt 2).
    const w2 = await claimJob(pool, "w2");
    expect(w2?.id).toBe(w1?.id);
    expect(w2?.attempts).toBe(2);

    // W's late transient retry must NOT resurrect the row W2 now owns.
    expect(await failJob(pool, w1!, "late transient from w1")).toBe("lost");

    const row = await pool.query(
      "SELECT status, locked_by, attempts FROM jobs WHERE id = $1",
      [w1!.id],
    );
    // Still claimed-and-running under W2; not reset to 'queued'.
    expect(row.rows[0].status).toBe("running");
    expect(row.rows[0].locked_by).toBe("w2");
    expect(row.rows[0].attempts).toBe(2);
    // The row is not re-claimable while W2 holds it (no second concurrent run).
    expect(await claimJob(pool, "w3")).toBeNull();
  });

  test("failJob retry still requeues when the caller still owns the running row", async () => {
    // Control for the guard above: the normal retry path (no intervening
    // re-claim) must keep working and return "retried".
    await enqueueJob(pool, "review", { n: 1 }, { maxAttempts: 3 });
    const job = await claimJob(pool, "w");
    expect(job?.attempts).toBe(1);
    expect(await failJob(pool, job!, "transient boom")).toBe("retried");
    const row = await pool.query("SELECT status FROM jobs WHERE id = $1", [job!.id]);
    expect(row.rows[0].status).toBe("queued");
  });

  test("completeJob does not stamp 'done' over a re-claimed running job", async () => {
    // Symmetric defense-in-depth: a worker finishing late must not mark a job
    // 'done' after the watchdog requeued it and another worker re-claimed it.
    await enqueueJob(pool, "review", { n: 1 }, { maxAttempts: 3 });
    const w1 = await claimJob(pool, "w1");

    // Watchdog requeue + W2 re-claim.
    await pool.query(
      "UPDATE jobs SET status = 'queued', locked_at = NULL, locked_by = NULL, run_after = now() WHERE id = $1",
      [w1!.id],
    );
    const w2 = await claimJob(pool, "w2");
    expect(w2?.id).toBe(w1?.id);

    // W1 completes late; the guard means it does not clobber W2's running claim.
    await completeJob(pool, w1!);
    const row = await pool.query("SELECT status, locked_by FROM jobs WHERE id = $1", [w1!.id]);
    expect(row.rows[0].status).toBe("running");
    expect(row.rows[0].locked_by).toBe("w2");
  });

  test("completeJob marks the job done and releases the lock", async () => {
    await enqueueJob(pool, "review", { n: 1 });
    const job = await claimJob(pool, "w");
    await completeJob(pool, job!);
    const row = await pool.query("SELECT status, locked_by FROM jobs");
    expect(row.rows[0].status).toBe("done");
    expect(row.rows[0].locked_by).toBeNull();
  });
});

describe("backoff schedule", () => {
  test("doubles per attempt and caps at 15 minutes", () => {
    expect(backoffMs(1)).toBe(30_000);
    expect(backoffMs(2)).toBe(60_000);
    expect(backoffMs(3)).toBe(120_000);
    expect(backoffMs(10)).toBe(15 * 60_000);
  });
});
