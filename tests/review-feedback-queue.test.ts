import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { Pool } from "pg";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewJobPayload } from "@/lib/queue";
import { enableDiagnosticConsent } from "@/lib/diagnostic-archive";
import { GitHubHttpError } from "@/lib/github/checks";
import { createEphemeralDatabase, type EphemeralDatabase } from "./ephemeral-database";

const describeDb = process.env.POSTIL_TEST_DATABASE_URL ? describe : describe.skip;
const originalFetch = globalThis.fetch;
const originalDatabase = process.env.DATABASE_URL;
const originalEnabled = process.env.POSTIL_REVIEW_FEEDBACK_ENABLED;
const originalSealingKey = process.env.POSTIL_SEALING_KEY;
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
let reply = "The documented deployment sequence includes a restore after initial installation.";
let updatedAt = "2026-09-01T12:00:00Z";
let authority: "authorized" | "denied" | "unavailable" = "authorized";
let authorityRateLimit: { status: number; retryAt: Date } | undefined;
let rejectContextRead = false;
let contextSignal: AbortSignal | undefined;
const rootId = 4_000_000_010;
const threadResponse = (async () => Response.json({ data: { repository: { databaseId: 71, nameWithOwner: "octo/repository",
  pullRequest: { headRefOid: headSha, state: "OPEN", isDraft: false, reviewThreads: {
    nodes: [{ isResolved: true, resolvedBy: { __typename: "User", databaseId: 51, login: "maintainer" },
      comments: { nodes: [
        { databaseId: String(rootId), author: { __typename: "Bot", login: "postil-dev[bot]" } },
        { databaseId: String(rootId + 1), author: { __typename: "User", databaseId: 51, login: "maintainer" }, body: reply, updatedAt },
        { databaseId: String(rootId + 2), author: { __typename: "Bot", login: "postil-dev[bot]" }, body: "Rechecking.", updatedAt },
      ], pageInfo: { hasNextPage: false } } }], pageInfo: { hasNextPage: false },
  } } } } })) as unknown as typeof fetch;
const realAuth = await import("@/lib/github/app-auth");
mock.module("@/lib/github/app-auth", () => ({ ...realAuth, getInstallationToken: async () => crypto.randomUUID() }));
const realActor = await import("@/lib/github/approval-actor");
mock.module("@/lib/github/approval-actor", () => ({ ...realActor,
  verifyLiveGithubAdmin: async (_review: unknown, actor: { id: number }) => authority === "unavailable" && actor.id === 51 && authorityRateLimit
    ? { outcome: "unavailable", rateLimit: authorityRateLimit }
    : { outcome: actor.id === 51 ? authority : "denied" },
}));
const realChecks = await import("@/lib/github/checks");
mock.module("@/lib/github/checks", () => ({ ...realChecks,
  getPullRequestReviewContext: async (_token: string, _repository: string, _pr: number, signal?: AbortSignal) => {
    contextSignal = signal;
    if (rejectContextRead) throw new DOMException("context request aborted", "AbortError");
    return { open: true, merged: false, draft: false, headSha, baseSha,
      authorGithubId: 51, authorLogin: "maintainer" };
  },
}));
const realEntitlement = await import("@/lib/private-repository-entitlement");
mock.module("@/lib/private-repository-entitlement", () => ({ ...realEntitlement,
  canProcessRepositoryInference: async () => ({ allowed: true }),
}));

const { admitReviewFeedbackEvent, reconcileReviewFeedback, reviewFeedbackDigest, reviewFeedbackEnabled, scheduleReviewFeedbackReconciliationJobs, serializeReviewFeedback, writeReviewFeedbackFile } = await import("@/lib/review-feedback");
const { claimJob, completeJob, enqueueJob, enqueueReviewJobOnce, failJob, isPermanentJobError, requeueJobsOwnedBy } = await import("@/lib/queue");
const { deferHostedReviewForRelease, activateHostedInferenceRelease } = await import("@/lib/release-job-rollout");
const { closeDb } = await import("@/lib/db");
const { controlReviewFeedbackMode } = await import("../scripts/control-review-feedback");
const { watchdogPass } = await import("@/worker/watchdog");

describeDb("durable review feedback admission", () => {
  let database: EphemeralDatabase;
  let repositoryId: number;
  let orgId: number;
  let installationId: number;
  const identity = { githubRepoId: 71, installationId: 81, prNumber: 17 };
  const reviewPayload = () => ({ ...identity, sourceInstallationId: installationId, sourceOrgId: orgId,
    repoFullName: "octo/repository", repositoryPrivate: false, headSha, baseSha });

  beforeAll(async () => {
    if (process.env.POSTIL_KEEP_TEST_DATABASE !== "1") throw new Error("feedback tests require database retention");
    database = await createEphemeralDatabase("review_feedback");
    process.env.DATABASE_URL = database.url;
    process.env.POSTIL_REVIEW_FEEDBACK_ENABLED = "1";
    process.env.POSTIL_SEALING_KEY = "ab".repeat(32);
    const org = await database.pool.query("INSERT INTO organizations (slug, name, github_org_id) VALUES ('feedback-owner', 'Feedback owner', 91) RETURNING id");
    orgId = Number(org.rows[0].id);
    const installation = await database.pool.query(`INSERT INTO installations
      (github_installation_id, org_id, account_login, account_type) VALUES (81, $1, 'octo', 'Organization') RETURNING id`, [orgId]);
    installationId = Number(installation.rows[0].id);
    const repository = await database.pool.query(`INSERT INTO repositories
      (installation_id, github_repo_id, full_name, enabled, private) VALUES ($1, 71, 'octo/repository', true, false) RETURNING id`, [installationId]);
    repositoryId = Number(repository.rows[0].id);
    const review = await database.pool.query(`INSERT INTO reviews
      (repository_id, source_org_id, source_installation_id, source_github_installation_id, source_github_repo_id,
       source_repo_full_name, pr_number, head_sha, base_sha, status, author_github_id, author_login, finished_at)
      VALUES ($1, $2, $3, 81, 71, 'octo/repository', 17, $4, $5, 'completed', 51, 'maintainer', now()) RETURNING id`,
    [repositoryId, orgId, installationId, "c".repeat(40), baseSha]);
    await database.pool.query(`INSERT INTO finding_publications
      (review_id, finding_id, stable_identity, initial_state, current_state, github_comment_id)
      VALUES ($1, 'historical-backup-finding', true, 'inline', 'resolved', $2)`, [review.rows[0].id, String(rootId)]);
    await database.pool.query(`INSERT INTO reviews
      (repository_id, source_org_id, source_installation_id, source_github_installation_id, source_github_repo_id,
       source_repo_full_name, pr_number, head_sha, base_sha, status, author_github_id, author_login, finished_at)
      VALUES ($1, $2, $3, 81, 71, 'octo/repository', 17, $4, $5, 'failed', 51, 'maintainer', now())`,
    [repositoryId, orgId, installationId, headSha, baseSha]);
    globalThis.fetch = threadResponse;
  }, 60_000);

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    await closeDb();
    if (originalDatabase === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabase;
    if (originalEnabled === undefined) delete process.env.POSTIL_REVIEW_FEEDBACK_ENABLED;
    else process.env.POSTIL_REVIEW_FEEDBACK_ENABLED = originalEnabled;
    if (originalSealingKey === undefined) delete process.env.POSTIL_SEALING_KEY;
    else process.env.POSTIL_SEALING_KEY = originalSealingKey;
    await database?.drop();
  });

  test("database control overrides the process flag and preserves inherit semantics", async () => {
    const pool = database.pool;
    const original = process.env.POSTIL_REVIEW_FEEDBACK_ENABLED;
    const event = { ...identity, rootCommentId: rootId, actor: { id: 51, login: "maintainer", type: "User" } };
    try {
      expect((await pool.query("SELECT id, mode FROM review_feedback_control")).rows).toEqual([{ id: 1, mode: "disabled" }]);
      process.env.POSTIL_REVIEW_FEEDBACK_ENABLED = "0";
      expect(await reviewFeedbackEnabled(pool)).toBe(false);
      process.env.POSTIL_REVIEW_FEEDBACK_ENABLED = "1";
      expect(await reviewFeedbackEnabled(pool)).toBe(false);
      await pool.query("UPDATE review_feedback_control SET mode = 'enabled' WHERE id = 1");
      expect(await reviewFeedbackEnabled(pool)).toBe(true);
      expect(await admitReviewFeedbackEvent(event, pool)).toBe(true);
      await pool.query("UPDATE jobs SET status = 'done' WHERE kind = 'review-feedback-reconciliation' AND status = 'queued'");
      process.env.POSTIL_REVIEW_FEEDBACK_ENABLED = "1";
      await pool.query("UPDATE review_feedback_control SET mode = 'disabled' WHERE id = 1");
      expect(await reviewFeedbackEnabled(pool)).toBe(false);
      expect(await admitReviewFeedbackEvent(event, pool)).toBe(false);
      expect(await scheduleReviewFeedbackReconciliationJobs(pool)).toBe(0);
      await reconcileReviewFeedback(identity, pool);
      expect((await pool.query("SELECT count(*)::int AS count FROM jobs WHERE kind IN ('review-feedback', 'review-feedback-reconciliation') AND status = 'queued'")).rows[0].count).toBe(0);
      await pool.query("UPDATE review_feedback_control SET mode = 'inherit' WHERE id = 1");
      expect(await reviewFeedbackEnabled(pool)).toBe(true);
      await expect(pool.query("INSERT INTO review_feedback_control (mode) VALUES ('enabled')"))
        .rejects.toThrow();
      await expect(pool.query("UPDATE review_feedback_control SET mode = 'invalid' WHERE id = 1"))
        .rejects.toThrow();
    } finally {
      await pool.query("UPDATE review_feedback_control SET mode = 'disabled' WHERE id = 1");
      if (original === undefined) delete process.env.POSTIL_REVIEW_FEEDBACK_ENABLED;
      else process.env.POSTIL_REVIEW_FEEDBACK_ENABLED = original;
    }
  });

  test("a failed or missing control read cannot admit or schedule feedback", async () => {
    const failed = { query: async () => { throw new Error("control read failed"); } } as unknown as typeof database.pool;
    const missing = { query: async () => ({ rows: [] }) } as unknown as typeof database.pool;
    const event = { ...identity, rootCommentId: rootId, actor: { id: 51, login: "maintainer", type: "User" } };
    expect(await reviewFeedbackEnabled(missing)).toBe(false);
    expect(await reviewFeedbackEnabled(failed)).toBe(false);
    expect(await admitReviewFeedbackEvent(event, failed)).toBe(false);
    expect(await scheduleReviewFeedbackReconciliationJobs(failed)).toBe(0);
    await reconcileReviewFeedback(identity, failed);
  });

  test("operator control dry-runs and changes only the expected database mode", async () => {
    const pool = database.pool;
    try {
      expect(await controlReviewFeedbackMode(pool, "disabled", "enabled", false)).toBe("dry-run");
      expect((await pool.query("SELECT mode FROM review_feedback_control WHERE id = 1")).rows[0].mode)
        .toBe("disabled");
      expect(await controlReviewFeedbackMode(pool, "disabled", "enabled", true)).toBe("confirmed");
      await expect(controlReviewFeedbackMode(pool, "disabled", "inherit", true)).rejects.toThrow(
        "does not match the expected mode",
      );
      expect((await pool.query("SELECT mode FROM review_feedback_control WHERE id = 1")).rows[0].mode)
        .toBe("enabled");
      expect(await controlReviewFeedbackMode(pool, "enabled", "disabled", true)).toBe("confirmed");
      expect(await reviewFeedbackEnabled(pool)).toBe(false);
    } finally {
      await pool.query("UPDATE review_feedback_control SET mode = 'enabled' WHERE id = 1");
    }
  });

  test("recovers historical evidence once, isolates old consumers, and retains context through legacy coalescing", async () => {
    const pool = database.pool;
    expect(await enableDiagnosticConsent("feedback-owner", 91, pool)).toBe(true);
    await pool.query("UPDATE review_feedback_control SET mode='enabled' WHERE id=1");
    await reconcileReviewFeedback(identity, pool);
    let archived = 0;
    for (let attempt = 0; attempt < 20; attempt++) {
      archived = Number((await pool.query(
        "SELECT count(*)::int AS count FROM diagnostic_archive_artifacts WHERE organization_id=$1 AND kind='thread_reply'",
        [orgId])).rows[0].count);
      if (archived > 0) break;
      await Bun.sleep(50);
    }
    expect(archived).toBeGreaterThan(0);
    let jobs = await pool.query("SELECT id, kind, payload FROM jobs WHERE kind IN ('review', 'review-feedback') ORDER BY id");
    expect(jobs.rows).toHaveLength(1);
    const first = jobs.rows[0];
    expect(first.kind).toBe("review-feedback");
    for (const field of ["installationId", "sourceOrgId", "sourceInstallationId", "githubRepoId", "repoFullName", "prNumber", "headSha", "baseSha"]) {
      await expect(pool.query("UPDATE jobs SET payload = jsonb_set(payload, ARRAY[$2]::text[], '\"changed\"'::jsonb) WHERE id = $1", [first.id, field]))
        .rejects.toThrow("publication identity is immutable");
    }
    await expect(pool.query("UPDATE jobs SET kind = 'review' WHERE id = $1", [first.id]))
      .rejects.toThrow("publication identity is immutable");
    expect(first.payload.reviewFeedback.threads[0]).toMatchObject({ findingId: "historical-backup-finding",
      rootCommentId: rootId, comments: [{ commentId: rootId + 1, body: reply }] });
    expect(first.payload.reviewFeedback.threads[0].comments).toHaveLength(1);
    await reconcileReviewFeedback(identity, pool);
    expect((await pool.query("SELECT count(*)::int AS count FROM review_feedback_requests")).rows[0].count).toBe(1);
    expect(await claimJob(pool, "old-consumer", ["review"])).toBeNull();

    // An older queued-work producer cannot erase exact same-head evidence.
    await pool.query("UPDATE jobs SET payload = $2::jsonb WHERE id = $1", [first.id, JSON.stringify(reviewPayload())]);
    expect((await pool.query("SELECT kind, payload FROM jobs WHERE id = $1", [first.id])).rows[0])
      .toMatchObject({ kind: "review-feedback", payload: { reviewFeedback: first.payload.reviewFeedback } });
    await pool.query("UPDATE jobs SET status = 'done' WHERE id = $1", [first.id]);
    await reconcileReviewFeedback(identity, pool);
    expect((await pool.query("SELECT count(*)::int AS count FROM jobs WHERE kind = 'review-feedback'")).rows[0].count).toBe(1);

    const queuedId = await enqueueReviewJobOnce(pool, reviewPayload());
    reply += " The deployment order is explicit.";
    updatedAt = "2026-09-01T12:01:00Z";
    await reconcileReviewFeedback(identity, pool);
    expect((await pool.query("SELECT kind FROM jobs WHERE id = $1", [queuedId])).rows[0].kind).toBe("review-feedback");
    expect(await claimJob(pool, "old-consumer", ["review"])).toBeNull();
    await pool.query("UPDATE jobs SET status = 'done' WHERE id = $1", [queuedId]);

    // Feedback arriving during a normal review survives the old completion SQL.
    const regularId = await enqueueReviewJobOnce(pool, reviewPayload());
    await pool.query("UPDATE jobs SET status = 'running', locked_by = 'old-consumer', locked_at = now() WHERE id = $1", [regularId]);
    reply += " The restore precedes reliance on persistent identities.";
    updatedAt = "2026-09-01T12:02:00Z";
    await reconcileReviewFeedback(identity, pool);
    const pending = (await pool.query("SELECT payload->'_postilCoalescedReviewPayload' AS pending FROM jobs WHERE id = $1", [regularId])).rows[0].pending;
    expect(pending.reviewFeedback.threads[0].comments[0].body).toBe(reply);
    await pool.query("UPDATE jobs SET payload = jsonb_set(payload, '{_postilCoalescedReviewPayload}', $2::jsonb) WHERE id = $1",
      [regularId, JSON.stringify(reviewPayload())]);
    await pool.query(`WITH finished AS (
      UPDATE jobs SET status = 'done' WHERE id = $1 RETURNING payload, max_attempts
    ) INSERT INTO jobs (kind, payload, max_attempts)
      SELECT 'review', payload->'_postilCoalescedReviewPayload', max_attempts FROM finished`, [regularId]);
    jobs = await pool.query("SELECT kind, payload FROM jobs WHERE status = 'queued' AND kind IN ('review', 'review-feedback')");
    expect(jobs.rows).toHaveLength(1);
    expect(jobs.rows[0].kind).toBe("review-feedback");
    expect(jobs.rows[0].payload.reviewFeedback.threads[0].comments[0].body).toBe(reply);
    expect(await claimJob(pool, "old-consumer", ["review"])).toBeNull();
    const claimed = await claimJob(pool, "feedback-consumer", ["review-feedback"]);
    expect(claimed?.kind).toBe("review-feedback");
    const preserved = claimed!.payload;
    expect(await requeueJobsOwnedBy(pool, "feedback-consumer", "interrupted", ["review", "review-feedback"], [claimed!.id])).toBe(1);
    let state = (await pool.query("SELECT status, attempts, payload FROM jobs WHERE id = $1", [claimed!.id])).rows[0];
    expect(state).toMatchObject({ status: "queued", attempts: 0, payload: preserved });
    await claimJob(pool, "feedback-consumer", ["review-feedback"]);
    expect(await deferHostedReviewForRelease(pool, { id: claimed!.id, lockedBy: "feedback-consumer", kind: "review-feedback" }, headSha)).toBe("deferred");
    state = (await pool.query("SELECT status, attempts, run_after = 'infinity'::timestamptz AS parked, payload FROM jobs WHERE id = $1", [claimed!.id])).rows[0];
    expect(state).toMatchObject({ status: "queued", attempts: 0, parked: true, payload: { reviewFeedback: preserved.reviewFeedback } });
    await activateHostedInferenceRelease(pool, headSha);
    state = (await pool.query("SELECT status, attempts, run_after <= now() AS ready, payload FROM jobs WHERE id = $1", [claimed!.id])).rows[0];
    expect(state).toMatchObject({ status: "queued", attempts: 0, ready: true, payload: { reviewFeedback: preserved.reviewFeedback } });
    expect((await pool.query("SELECT count(*)::int AS count FROM finding_approvals")).rows[0].count).toBe(0);
  });

  test("a cancelled final context read cannot admit a feedback request", async () => {
    const pool = database.pool;
    const before = (await pool.query("SELECT count(*)::int AS count FROM review_feedback_requests")).rows[0].count;
    reply += " A further explanation.";
    updatedAt = "2026-09-01T12:03:00Z";
    rejectContextRead = true;
    try {
      await expect(reconcileReviewFeedback(identity, pool)).rejects.toThrow("context request aborted");
      expect(contextSignal).toBeInstanceOf(AbortSignal);
      expect((await pool.query("SELECT count(*)::int AS count FROM review_feedback_requests")).rows[0].count).toBe(before);
    } finally { rejectContextRead = false; }
  });

  test("admits only authorized humans and deduplicates event and poll wake-ups", async () => {
    const pool = database.pool;
    const event = { ...identity, rootCommentId: rootId, actor: { id: 51, login: "maintainer", type: "User" } };
    expect(await admitReviewFeedbackEvent({ ...event, actor: { id: 52, login: "visitor", type: "User" } }, pool)).toBe(false);
    expect(await admitReviewFeedbackEvent({ ...event, actor: { id: 51, login: "maintainer", type: "Bot" } }, pool)).toBe(false);
    expect(await admitReviewFeedbackEvent({ ...event, rootCommentId: rootId + 100 }, pool)).toBe(false);
    expect(await admitReviewFeedbackEvent(event, pool)).toBe(true);
    expect(await admitReviewFeedbackEvent(event, pool)).toBe(false);
    expect(await scheduleReviewFeedbackReconciliationJobs(pool, new Date(Date.now() + 6 * 60_000))).toBe(0);
    authority = "unavailable";
    await expect(admitReviewFeedbackEvent(event, pool)).rejects.toThrow("authority is unavailable");
    authority = "authorized";
  });

  test("a rate-limited authority lookup surfaces the reset time without admitting feedback", async () => {
    const pool = database.pool;
    const originalMode = (await pool.query("SELECT mode FROM review_feedback_control WHERE id = 1")).rows[0].mode;
    await pool.query("UPDATE review_feedback_control SET mode = 'enabled' WHERE id = 1");
    const admitted = async () => (await pool.query(
      "SELECT count(*)::int AS n FROM jobs WHERE kind IN ('review', 'review-feedback') AND payload->>'prNumber' = '17' AND status IN ('queued', 'running')")).rows[0].n;
    const before = await admitted();
    authority = "unavailable";
    try {
      const retryAt = new Date(Date.now() + 600_000);
      authorityRateLimit = { status: 403, retryAt };
      let thrown: unknown;
      try { await reconcileReviewFeedback(identity, pool); } catch (error) { thrown = error; }
      expect(thrown).toBeInstanceOf(GitHubHttpError);
      expect((thrown as GitHubHttpError).retryAt).toEqual(retryAt);
      expect((thrown as GitHubHttpError).status).toBe(403);
      expect(await admitted()).toBe(before);

      authorityRateLimit = undefined;
      await expect(reconcileReviewFeedback(identity, pool)).rejects.toThrow("review feedback actor authority is unavailable");
      expect(await admitted()).toBe(before);
    } finally {
      authorityRateLimit = undefined;
      authority = "authorized";
      await pool.query("UPDATE review_feedback_control SET mode = $1 WHERE id = 1", [originalMode]);
    }
  });

  test("a rate-limited thread read surfaces the reset time without admitting feedback", async () => {
    const pool = database.pool;
    const originalMode = (await pool.query("SELECT mode FROM review_feedback_control WHERE id = 1")).rows[0].mode;
    await pool.query("UPDATE review_feedback_control SET mode = 'enabled' WHERE id = 1");
    const admitted = async () => (await pool.query(
      "SELECT count(*)::int AS n FROM jobs WHERE kind IN ('review', 'review-feedback') AND payload->>'prNumber' = '17' AND status IN ('queued', 'running')")).rows[0].n;
    const before = await admitted();
    const reset = Math.floor(Date.now() / 1000) + 600;
    try {
      globalThis.fetch = (async () => new Response("API rate limit exceeded", { status: 403, headers: {
        "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset),
      } })) as unknown as typeof fetch;
      let thrown: unknown;
      try { await reconcileReviewFeedback(identity, pool); } catch (error) { thrown = error; }
      expect(thrown).toBeInstanceOf(GitHubHttpError);
      expect(thrown).toMatchObject({ status: 403, retryAt: new Date(reset * 1000 + 1_000) });
      expect(await admitted()).toBe(before);
      const poll = (await pool.query(
        "SELECT last_error FROM review_feedback_polls WHERE github_repo_id = 71 AND pr_number = 17")).rows[0];
      expect(poll.last_error).toContain("rate limited until");

      globalThis.fetch = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
      await expect(reconcileReviewFeedback(identity, pool)).rejects.toThrow("review feedback read failed with HTTP 503");
      expect(await admitted()).toBe(before);
    } finally {
      globalThis.fetch = threadResponse;
      await pool.query("UPDATE review_feedback_control SET mode = $1 WHERE id = 1", [originalMode]);
    }
  });

  test("generic watchdog recovery retains an interrupted polling job and its retry budget", async () => {
    const pool = database.pool;
    const poll = (await pool.query("SELECT id, payload FROM jobs WHERE kind = 'review-feedback-reconciliation' AND status = 'queued' LIMIT 1")).rows[0];
    expect(poll).toBeDefined();
    await pool.query("UPDATE jobs SET status = 'running', attempts = 1, locked_by = 'interrupted-poller', locked_at = now() - interval '11 minutes' WHERE id = $1", [poll.id]);
    await watchdogPass();
    const recovered = (await pool.query("SELECT kind, status, attempts, max_attempts, payload, locked_by FROM jobs WHERE id = $1", [poll.id])).rows[0];
    expect(recovered).toEqual({ kind: "review-feedback-reconciliation", status: "queued", attempts: 1,
      max_attempts: 5, payload: poll.payload, locked_by: null });
    expect(await scheduleReviewFeedbackReconciliationJobs(pool, new Date(Date.now() + 60 * 60_000))).toBe(0);
    const claimed = await claimJob(pool, "replacement-poller", ["review-feedback-reconciliation"]);
    expect(claimed?.payload).toEqual(poll.payload);
  });

  test("head changes isolate evidence while same-head coalescing retains its exact trigger digest", async () => {
    const pool = database.pool;
    const firstHead = "e".repeat(40);
    const nextHead = "f".repeat(40);
    const normal = (head: string) => ({ ...reviewPayload(), prNumber: 61, headSha: head });
    const feedback = (head: string, body: string) => {
      const reviewFeedback = { version: 1 as const, repository: "octo/repository", prNumber: 61, headSha: head,
        threads: [{ findingId: "finding", rootCommentId: rootId, resolved: false,
          comments: [{ commentId: rootId + 1, author: { id: 51, login: "maintainer" }, body, updatedAt }] }] };
      return { ...normal(head), reviewFeedback,
        trigger: { source: "finding_feedback" as const, feedbackDigest: reviewFeedbackDigest(reviewFeedback) } };
    };
    const first = feedback(firstHead, "Evidence on the first head.");
    const firstId = await enqueueReviewJobOnce(pool, first);
    const nextId = await enqueueReviewJobOnce(pool, normal(nextHead));
    expect(nextId).not.toBe(firstId);
    let payload = (await pool.query("SELECT payload FROM jobs WHERE id = $1", [nextId])).rows[0].payload;
    expect(payload.reviewFeedback).toBeUndefined();
    expect(payload.trigger).toBeUndefined();
    expect(payload.headSha).toBe(nextHead);

    const next = feedback(nextHead, "Evidence bound to the next head.");
    await enqueueReviewJobOnce(pool, next);
    await enqueueReviewJobOnce(pool, normal(nextHead));
    payload = (await pool.query("SELECT payload FROM jobs WHERE id = $1", [nextId])).rows[0].payload;
    expect(payload.reviewFeedback.headSha).toBe(nextHead);
    expect(payload.trigger.feedbackDigest).toBe(reviewFeedbackDigest(payload.reviewFeedback));
    expect(payload.trigger.feedbackDigest).not.toBe(first.trigger.feedbackDigest);

    await pool.query("UPDATE jobs SET status = 'running', locked_by = 'coalescing-worker', locked_at = now() WHERE id = $1", [nextId]);
    const edited = feedback(nextHead, "An edited explanation bound to the next head.");
    await enqueueReviewJobOnce(pool, edited);
    await enqueueReviewJobOnce(pool, normal(nextHead));
    payload = (await pool.query("SELECT payload FROM jobs WHERE id = $1", [nextId])).rows[0].payload;
    expect(payload.trigger.feedbackDigest).toBe(next.trigger.feedbackDigest);
    const pending = payload._postilCoalescedReviewPayload;
    expect(pending.headSha).toBe(nextHead);
    expect(pending.trigger.feedbackDigest).toBe(reviewFeedbackDigest(pending.reviewFeedback));
    expect(pending.trigger.feedbackDigest).toBe(edited.trigger.feedbackDigest);
  });

  for (const kind of ["review", "review-feedback"] as const) {
    test(`${kind} publication recovery retains newest feedback through queue transitions`, async () => {
      const pool = database.pool;
      const prNumber = kind === "review" ? 70 : 71;
      const base = { ...reviewPayload(), prNumber };
      const feedback = (body: string) => {
        const reviewFeedback = { version: 1 as const, repository: base.repoFullName, prNumber, headSha,
          threads: [{ findingId: "recovery", rootCommentId: rootId, resolved: false,
            comments: [{ commentId: rootId + 1, author: { id: 51, login: "maintainer" }, body, updatedAt }] }] };
        return { ...base, reviewFeedback,
          trigger: { source: "finding_feedback" as const, feedbackDigest: reviewFeedbackDigest(reviewFeedback) } };
      };
      const original = { ...(kind === "review" ? base : feedback("Original evidence")), recoveryReviewId: 1000 + prNumber };
      const id = await enqueueJob(pool, kind, original);
      const read = async () => (await pool.query("SELECT status,attempts,payload FROM jobs WHERE id=$1", [id])).rows[0];
      const count = async () => Number((await pool.query("SELECT count(*)::int AS count FROM jobs WHERE payload->>'prNumber'=$1 AND kind IN ('review','review-feedback')", [String(prNumber)])).rows[0].count);
      const claim = async (attempts: number) => {
        await pool.query("UPDATE jobs SET status='running',locked_by='recovery-owner',locked_at=now(),attempts=$2 WHERE id=$1", [id, attempts]);
        return { id, lockedBy: "recovery-owner", attempts, maxAttempts: 3 };
      };
      await enqueueReviewJobOnce(pool, feedback("First incoming evidence"));
      const latest = feedback("Latest incoming evidence");
      await enqueueReviewJobOnce(pool, latest);
      await enqueueReviewJobOnce(pool, base);
      const retained = { ...original, _postilCoalescedReviewPayload: latest };
      expect((await read()).payload).toEqual(retained);
      expect(await failJob(pool, await claim(1), "transient verification failure")).toBe("retried");
      expect((await read()).payload).toEqual(retained);
      expect(await count()).toBe(1);
      await claim(2);
      expect(await requeueJobsOwnedBy(pool, "recovery-owner", "shutdown", [kind], [id])).toBe(1);
      expect(await read()).toMatchObject({ status: "queued", attempts: 1, payload: original });
      expect(await count()).toBe(1);
      await expect(pool.query("UPDATE jobs SET payload=$2 WHERE id=$1", [id, JSON.stringify(latest)]))
        .rejects.toThrow("review recovery identity is immutable");
      expect(await completeJob(pool, await claim(2))).toBe("coalesced");
      const followups = (await pool.query("SELECT kind,payload FROM jobs WHERE id<>$1 AND payload->>'prNumber'=$2", [id, String(prNumber)])).rows;
      expect(followups).toEqual([{ kind: "review-feedback", payload: latest }]);
      expect(await completeJob(pool, { id, lockedBy: "recovery-owner" })).toBe("lost");
      expect(await count()).toBe(2);
    });
  }

  for (const withFollowup of [false, true]) {
    test(`terminal recovery failure retains pending evidence without promotion (${withFollowup})`, async () => {
      const pool = database.pool;
      const prNumber = withFollowup ? 73 : 72;
      const pending = { ...reviewPayload(), prNumber };
      const payload = { ...pending, recoveryReviewId: 1000 + prNumber, _postilCoalescedReviewPayload: pending };
      const id = await enqueueJob(pool, "review", payload);
      await pool.query("UPDATE jobs SET status='running',locked_by='terminal-owner',locked_at=now(),attempts=3 WHERE id=$1", [id]);
      expect(await failJob(pool, { id, lockedBy: "terminal-owner", attempts: 3, maxAttempts: 3 }, "terminal failure",
        withFollowup ? { permanent: true, failureFollowup: { kind: "respond-failure-comment", payload: { prNumber }, maxAttempts: 5 } } : {})).toBe("failed");
      expect((await pool.query("SELECT status,payload FROM jobs WHERE id=$1", [id])).rows[0]).toEqual({ status: "failed", payload });
      expect((await pool.query("SELECT count(*)::int AS count FROM jobs WHERE kind IN ('review','review-feedback') AND payload->>'prNumber'=$1", [String(prNumber)])).rows[0].count).toBe(1);
    });
  }

  for (const transition of ["retry", "recovery"] as const) {
    for (const pendingKind of ["review-feedback", "review"] as const) {
      test(`disabled feedback control preserves ${transition} semantics with pending ${pendingKind}`, async () => {
        const pool = database.pool;
        const prNumber = 210 + ["retry", "recovery"].indexOf(transition) * 2
          + ["review-feedback", "review"].indexOf(pendingKind);
        const pending = { ...reviewPayload(), prNumber,
          ...(pendingKind === "review-feedback" ? { reviewFeedback: { version: 1, threads: [] } } : {}) };
        const payload = { ...reviewPayload(), prNumber, _postilCoalescedReviewPayload: pending };
        const inserted = await pool.query<{ id: string }>(`INSERT INTO jobs
          (kind, payload, status, attempts, max_attempts, locked_by, locked_at)
          VALUES ('review', $1, 'running', 1, 3, 'disabled-feedback-owner', now()) RETURNING id`,
        [JSON.stringify(payload)]);
        const id = Number(inserted.rows[0]!.id);
        await pool.query("UPDATE review_feedback_control SET mode = 'disabled' WHERE id = 1");
        try {
          const before = new Date();
          const outcome = transition === "retry"
            ? await failJob(pool, { id, lockedBy: "disabled-feedback-owner", attempts: 1, maxAttempts: 3 }, "temporary failure")
            : await requeueJobsOwnedBy(pool, "disabled-feedback-owner", "shutdown", ["review"], [id]);
          expect(outcome).toBe(pendingKind === "review-feedback"
            ? (transition === "retry" ? "retried" : 1)
            : (transition === "retry" ? "coalesced" : 1));
          const original = (await pool.query(
            "SELECT status, attempts, payload, locked_by, locked_at, last_error, run_after FROM jobs WHERE id = $1",
            [id],
          )).rows[0];
          expect(original.payload).toEqual(payload);
          expect(original.locked_by).toBeNull();
          expect(original.locked_at).toBeNull();
          expect(original.last_error).toBe(transition === "retry" ? "temporary failure" : "shutdown");
          const followups = (await pool.query(
            "SELECT kind, payload FROM jobs WHERE id <> $1 AND payload->>'prNumber' = $2 ORDER BY id",
            [id, String(prNumber)],
          )).rows;
          if (pendingKind === "review-feedback") {
            expect(original.status).toBe("queued");
            expect(original.attempts).toBe(transition === "retry" ? 1 : 0);
            expect(new Date(original.run_after).getTime()).toBeGreaterThanOrEqual(
              before.getTime() + (transition === "retry" ? 30_000 : 0),
            );
            expect(followups).toEqual([]);
          } else {
            expect(original.status).toBe(transition === "retry" ? "failed" : "done");
            expect(original.attempts).toBe(1);
            expect(followups).toEqual([{ kind: "review", payload: pending }]);
          }
        } finally {
          await pool.query("UPDATE review_feedback_control SET mode = 'enabled' WHERE id = 1");
        }
      });
    }
  }

  test("finding feedback provenance requires a matching source alongside its digest", async () => {
    const insert = (context: unknown) => database.pool.query(`INSERT INTO reviews
      (repository_id, source_org_id, source_installation_id, source_github_installation_id, source_github_repo_id,
       source_repo_full_name, pr_number, head_sha, base_sha, status, author_github_id, author_login, trigger_source, trigger_context)
      VALUES ($1, $2, $3, 81, 71, 'octo/repository', 18, $4, $5, 'failed', 51, 'maintainer', 'finding_feedback', $6::jsonb)
      RETURNING trigger_context`, [repositoryId, orgId, installationId, headSha, baseSha, JSON.stringify(context)]);
    const feedbackDigest = "d".repeat(64);
    expect((await insert({ source: "finding_feedback", feedbackDigest })).rows[0].trigger_context)
      .toEqual({ source: "finding_feedback", feedbackDigest });
    for (const context of [{ feedbackDigest }, { source: null, feedbackDigest }, { source: "requested_review", feedbackDigest }]) {
      await expect(insert(context)).rejects.toMatchObject({ code: "23514", constraint: "reviews_trigger_context_check" });
    }
  });

  for (const kind of ["review-feedback-reconciliation", "review-feedback"] as const) {
    test(`disable waits for an in-flight ${kind} admission`, async () => {
      const pool = database.pool;
      const prNumber = kind === "review-feedback" ? 181 : 180;
      const review = await pool.query(`INSERT INTO reviews
        (repository_id, source_org_id, source_installation_id, source_github_installation_id, source_github_repo_id,
         source_repo_full_name, pr_number, head_sha, base_sha, status, author_github_id, author_login, finished_at)
        VALUES ($1, $2, $3, 81, 71, 'octo/repository', $4, $5, $6, 'completed', 51, 'maintainer', now()) RETURNING id`,
      [repositoryId, orgId, installationId, prNumber, headSha, baseSha]);
      await pool.query(`INSERT INTO finding_publications
        (review_id, finding_id, stable_identity, initial_state, current_state, github_comment_id)
        VALUES ($1, 'race-finding', true, 'inline', 'resolved', $2)`, [review.rows[0].id, String(rootId)]);
      await pool.query("UPDATE review_feedback_control SET mode = 'enabled' WHERE id = 1");

      const blocker = await pool.connect();
      let admission: Promise<unknown> | undefined;
      let disable: Promise<unknown> | undefined;
      try {
        await blocker.query("BEGIN");
        const lockKey = kind === "review-feedback"
          ? `postil:review-pr:71\u001f${prNumber}`
          : `postil:feedback-poll:71:${prNumber}`;
        await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);
        admission = kind === "review-feedback"
          ? reconcileReviewFeedback({ ...identity, prNumber }, pool)
          : admitReviewFeedbackEvent({ ...identity, prNumber, rootCommentId: rootId,
              actor: { id: 51, login: "maintainer", type: "User" } }, pool);

        let waiting = false;
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const result = await pool.query(`SELECT EXISTS (
            SELECT 1 FROM pg_locks lock JOIN pg_stat_activity activity ON activity.pid = lock.pid
             WHERE activity.datname = current_database() AND lock.locktype = 'advisory' AND NOT lock.granted
          ) AS waiting`);
          waiting = result.rows[0].waiting;
          if (waiting) break;
          await Bun.sleep(10);
        }
        expect(waiting).toBe(true);

        let disabled = false;
        disable = controlReviewFeedbackMode(pool, "enabled", "disabled", true).then((result) => {
          disabled = true;
          return result;
        });
        await Bun.sleep(100);
        expect(disabled).toBe(false);
        await blocker.query("COMMIT");
        await admission;
        expect(await disable).toBe("confirmed");

        const inserted = await pool.query("SELECT count(*)::int AS count FROM jobs WHERE kind = $1 AND payload->>'prNumber' = $2", [kind, String(prNumber)]);
        expect(inserted.rows[0].count).toBe(1);
        expect(await reviewFeedbackEnabled(pool)).toBe(false);
        if (kind === "review-feedback") {
          await reconcileReviewFeedback({ ...identity, prNumber }, pool);
        } else {
          expect(await admitReviewFeedbackEvent({ ...identity, prNumber, rootCommentId: rootId,
            actor: { id: 51, login: "maintainer", type: "User" } }, pool)).toBe(false);
        }
        const afterDisable = await pool.query("SELECT count(*)::int AS count FROM jobs WHERE kind = $1 AND payload->>'prNumber' = $2", [kind, String(prNumber)]);
        expect(afterDisable.rows[0].count).toBe(1);
      } finally {
        await blocker.query("ROLLBACK").catch(() => undefined);
        blocker.release();
        await Promise.allSettled([admission, disable].filter((value) => value !== undefined));
        await pool.query("UPDATE review_feedback_control SET mode = 'enabled' WHERE id = 1");
      }
    }, 15_000);
  }

  test("scheduler selection and insertion serialize with feedback disable", async () => {
    const pool = database.pool;
    const prNumber = 188;
    const review = await pool.query(`INSERT INTO reviews
      (repository_id, source_org_id, source_installation_id, source_github_installation_id, source_github_repo_id,
       source_repo_full_name, pr_number, head_sha, base_sha, status, author_github_id, author_login, finished_at)
      VALUES ($1, $2, $3, 81, 71, 'octo/repository', $4, $5, $6, 'completed', 51, 'maintainer', now()) RETURNING id`,
    [repositoryId, orgId, installationId, prNumber, headSha, baseSha]);
    await pool.query(`INSERT INTO finding_publications
      (review_id, finding_id, stable_identity, initial_state, current_state, github_comment_id)
      VALUES ($1, 'scheduler-race', true, 'inline', 'resolved', $2)`, [review.rows[0].id, String(rootId)]);
    await pool.query("UPDATE review_feedback_control SET mode = 'enabled' WHERE id = 1");

    let selectionStarted!: () => void;
    const selecting = new Promise<void>((resolve) => { selectionStarted = resolve; });
    let resumeSelection!: () => void;
    const selectionMayContinue = new Promise<void>((resolve) => { resumeSelection = resolve; });
    const gateQuery = async (query: (...args: unknown[]) => Promise<unknown>, args: unknown[]) => {
      if (typeof args[0] === "string" && args[0].includes("WITH candidates AS MATERIALIZED")) {
        selectionStarted();
        await selectionMayContinue;
      }
      return query(...args);
    };
    const gatedPool = new Proxy(pool, {
      get(target, property) {
        if (property === "query") return (...args: unknown[]) =>
          gateQuery(target.query.bind(target) as (...args: unknown[]) => Promise<unknown>, args);
        if (property === "connect") return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(connection, key) {
              if (key === "query") return (...args: unknown[]) =>
                gateQuery(connection.query.bind(connection) as (...args: unknown[]) => Promise<unknown>, args);
              const value = Reflect.get(connection, key);
              return typeof value === "function" ? value.bind(connection) : value;
            },
          });
        };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    let scheduling: Promise<number> | undefined;
    let disabling: Promise<unknown> | undefined;
    try {
      scheduling = scheduleReviewFeedbackReconciliationJobs(gatedPool);
      await selecting;
      let disabled = false;
      disabling = controlReviewFeedbackMode(pool, "enabled", "disabled", true).then((result) => {
        disabled = true;
        return result;
      });
      await Bun.sleep(100);
      expect(disabled).toBe(false);
      resumeSelection();
      expect(await scheduling).toBeGreaterThanOrEqual(1);
      expect(await disabling).toBe("confirmed");
      const jobs = await pool.query("SELECT count(*)::int AS count FROM jobs WHERE kind = 'review-feedback-reconciliation' AND payload->>'prNumber' = $1", [String(prNumber)]);
      expect(jobs.rows[0].count).toBe(1);
    } finally {
      resumeSelection();
      await Promise.allSettled([scheduling, disabling].filter((value) => value !== undefined));
      await pool.query("UPDATE review_feedback_control SET mode = 'enabled' WHERE id = 1");
    }
  }, 15_000);

  test("full feedback admission does not exhaust a single-connection queue pool", async () => {
    const prNumber = 182;
    const review = await database.pool.query(`INSERT INTO reviews
      (repository_id, source_org_id, source_installation_id, source_github_installation_id, source_github_repo_id,
       source_repo_full_name, pr_number, head_sha, base_sha, status, author_github_id, author_login, finished_at)
      VALUES ($1, $2, $3, 81, 71, 'octo/repository', $4, $5, $6, 'completed', 51, 'maintainer', now()) RETURNING id`,
    [repositoryId, orgId, installationId, prNumber, headSha, baseSha]);
    await database.pool.query(`INSERT INTO finding_publications
      (review_id, finding_id, stable_identity, initial_state, current_state, github_comment_id)
      VALUES ($1, 'pool-capacity-finding', true, 'inline', 'resolved', $2)`, [review.rows[0].id, String(rootId)]);
    const limitedPool = new Pool({ connectionString: database.url, max: 1, connectionTimeoutMillis: 500 });
    try {
      await reconcileReviewFeedback({ ...identity, prNumber }, limitedPool);
      const jobs = await database.pool.query("SELECT count(*)::int AS count FROM jobs WHERE kind = 'review-feedback' AND payload->>'prNumber' = $1", [String(prNumber)]);
      expect(jobs.rows[0].count).toBe(1);
    } finally {
      await limitedPool.end();
    }
  });

  for (const transition of ["complete", "retry", "terminal", "terminal-followup", "recovery"] as const) {
    test(`disable serializes with ${transition} coalesced feedback promotion`, async () => {
      const pool = database.pool;
      const prNumber = 200 + ["complete", "retry", "terminal", "terminal-followup", "recovery"].indexOf(transition);
      const pending = { ...reviewPayload(), prNumber, reviewFeedback: {
        version: 1 as const, repository: "octo/repository", prNumber, headSha,
        threads: [{ findingId: "pending", rootCommentId: rootId, resolved: false,
          comments: [{ commentId: rootId + 1, author: { id: 51, login: "maintainer" }, body: reply, updatedAt }] }],
      } };
      const run = async (id: number) => {
        const claim = { id, lockedBy: "transition-owner", attempts: 1, maxAttempts: 3 };
        switch (transition) {
          case "complete": return completeJob(pool, claim);
          case "retry": return failJob(pool, claim, "temporary failure");
          case "terminal": return failJob(pool, claim, "final failure", { permanent: true });
          case "terminal-followup": return failJob(pool, claim, "final failure", { permanent: true,
            failureFollowup: { kind: "respond-failure-comment", payload: { prNumber }, maxAttempts: 5 } });
          case "recovery": return requeueJobsOwnedBy(pool, "transition-owner", "shutdown", ["review"], [id]);
        }
      };
      const prepare = async () => {
        const inserted = await pool.query<{ id: string }>(`INSERT INTO jobs (kind, payload, status, locked_by, locked_at)
          VALUES ('review', $1, 'running', 'transition-owner', now()) RETURNING id`,
        [JSON.stringify({ ...reviewPayload(), prNumber, _postilCoalescedReviewPayload: pending })]);
        return Number(inserted.rows[0]!.id);
      };

      await pool.query("UPDATE review_feedback_control SET mode = 'enabled' WHERE id = 1");
      const firstId = await prepare();
      const blocker = await pool.connect();
      let running: Promise<unknown> | undefined;
      let disabling: Promise<unknown> | undefined;
      try {
        await blocker.query("BEGIN");
        await blocker.query("SELECT id FROM jobs WHERE id = $1 FOR UPDATE", [firstId]);
        running = run(firstId);
        let transitionWaiting = false;
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const state = await pool.query(`SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
              AND wait_event_type = 'Lock' AND query LIKE 'WITH transitioned AS (%'
          ) AS waiting`);
          if (state.rows[0].waiting) { transitionWaiting = true; break; }
          await Bun.sleep(10);
        }
        expect(transitionWaiting).toBe(true);
        let disabled = false;
        disabling = controlReviewFeedbackMode(pool, "enabled", "disabled", true).then((result) => {
          disabled = true;
          return result;
        });
        await Bun.sleep(50);
        expect(disabled).toBe(false);
        await blocker.query("COMMIT");
        const outcome = await running;
        expect(outcome).toBe(transition === "recovery" ? 1 : "coalesced");
        expect(await disabling).toBe("confirmed");
        const promoted = await pool.query("SELECT count(*)::int AS count FROM jobs WHERE kind = 'review-feedback' AND payload->>'prNumber' = $1", [String(prNumber)]);
        expect(promoted.rows[0].count).toBe(1);
        await pool.query("UPDATE jobs SET status = 'done' WHERE kind = 'review-feedback' AND payload->>'prNumber' = $1", [String(prNumber)]);

        const secondId = await prepare();
        const afterDisable = await run(secondId);
        expect(afterDisable).toBe(transition === "recovery" ? 1 : transition === "retry" ? "retried" : transition === "complete" ? "coalesced" : "failed");
        if (transition === "retry" || transition === "recovery") {
          const original = await pool.query("SELECT status, locked_by FROM jobs WHERE id = $1", [secondId]);
          expect(original.rows[0]).toEqual({ status: "queued", locked_by: null });
        }
        const final = await pool.query("SELECT count(*)::int AS count FROM jobs WHERE kind = 'review-feedback' AND payload->>'prNumber' = $1", [String(prNumber)]);
        expect(final.rows[0].count).toBe(transition === "complete" ? 2 : 1);
        if (transition === "complete") {
          const retained = await pool.query("SELECT kind, payload, status FROM jobs WHERE id = $1", [secondId]);
          expect(retained.rows[0]).toEqual({ kind: "review", payload: {
            ...reviewPayload(), prNumber, _postilCoalescedReviewPayload: pending,
          }, status: "done" });
        }
        if (transition === "terminal-followup") {
          const followups = await pool.query("SELECT count(*)::int AS count FROM jobs WHERE kind = 'respond-failure-comment' AND payload->>'prNumber' = $1", [String(prNumber)]);
          expect(followups.rows[0].count).toBe(1);
        }
      } finally {
        await blocker.query("ROLLBACK").catch(() => undefined);
        blocker.release();
        await Promise.allSettled([running, disabling].filter((value) => value !== undefined));
        await pool.query("UPDATE review_feedback_control SET mode = 'enabled' WHERE id = 1");
      }
    }, 15_000);
  }

  test("completion retains previously coalesced feedback after admission is disabled", async () => {
    const pool = database.pool;
    const prNumber = 230;
    const pending = { ...reviewPayload(), prNumber, reviewFeedback: {
      version: 1 as const, repository: "octo/repository", prNumber, headSha, threads: [],
    } };
    const original = { ...reviewPayload(), prNumber, _postilCoalescedReviewPayload: pending };
    const inserted = await pool.query<{ id: string }>(`INSERT INTO jobs
      (kind, payload, status, locked_by, locked_at)
      VALUES ('review', $1, 'running', 'completion-owner', now()) RETURNING id`,
    [JSON.stringify(original)]);
    const id = Number(inserted.rows[0]!.id);
    await pool.query("UPDATE review_feedback_control SET mode = 'disabled' WHERE id = 1");
    try {
      expect(await completeJob(pool, { id, lockedBy: "completion-owner" })).toBe("coalesced");
      const rows = (await pool.query(
        "SELECT id, kind, payload, status, locked_by, locked_at, attempts FROM jobs WHERE payload->>'prNumber' = $1 ORDER BY id",
        [String(prNumber)],
      )).rows;
      expect(rows).toEqual([
        { id: String(id), kind: "review", payload: original,
          status: "done", locked_by: null, locked_at: null, attempts: 0 },
        { id: expect.any(String), kind: "review-feedback", payload: pending,
          status: "queued", locked_by: null, locked_at: null, attempts: 0 },
      ]);
      expect(await enqueueReviewJobOnce(pool, { ...pending, prNumber: prNumber + 1,
        reviewFeedback: { ...pending.reviewFeedback, prNumber: prNumber + 1 } })).toBeNull();
      expect((await pool.query("SELECT count(*)::int AS count FROM jobs WHERE payload->>'prNumber' = $1",
        [String(prNumber + 1)])).rows[0].count).toBe(0);
    } finally {
      await pool.query("UPDATE review_feedback_control SET mode = 'enabled' WHERE id = 1");
    }
  });

  test("disabled completion preserves feedback queued behind a recovery job", async () => {
    const pool = database.pool;
    const prNumber = 231;
    const pending = { ...reviewPayload(), prNumber, reviewFeedback: {
      version: 1 as const, repository: "octo/repository", prNumber, headSha, threads: [],
    } };
    const original = { ...reviewPayload(), prNumber, recoveryReviewId: 123456,
      _postilCoalescedReviewPayload: pending };
    const inserted = await pool.query<{ id: string }>(`INSERT INTO jobs
      (kind, payload, status, locked_by, locked_at)
      VALUES ('review', $1, 'running', 'recovery-completion-owner', now()) RETURNING id`,
    [JSON.stringify(original)]);
    const id = Number(inserted.rows[0]!.id);
    await pool.query("UPDATE review_feedback_control SET mode = 'disabled' WHERE id = 1");
    try {
      expect(await completeJob(pool, { id, lockedBy: "recovery-completion-owner" })).toBe("coalesced");
      const rows = (await pool.query(
        "SELECT id, kind, payload, status FROM jobs WHERE payload->>'prNumber' = $1 ORDER BY id",
        [String(prNumber)],
      )).rows;
      expect(rows).toEqual([
        { id: String(id), kind: "review", payload: original, status: "done" },
        { id: expect.any(String), kind: "review-feedback", payload: pending, status: "queued" },
      ]);
    } finally {
      await pool.query("UPDATE review_feedback_control SET mode = 'enabled' WHERE id = 1");
    }
  });

  test("feedback completion takes enqueue identity lock before the job row", async () => {
    const pool = database.pool;
    const prNumber = 232;
    const pending = { ...reviewPayload(), prNumber, reviewFeedback: {
      version: 1 as const, repository: "octo/repository", prNumber, headSha, threads: [],
    } };
    const original = { ...reviewPayload(), prNumber, recoveryReviewId: 123457,
      _postilCoalescedReviewPayload: pending };
    const inserted = await pool.query<{ id: string }>(`INSERT INTO jobs
      (kind, payload, status, locked_by, locked_at)
      VALUES ('review', $1, 'running', 'lock-order-owner', now()) RETURNING id`,
    [JSON.stringify(original)]);
    const id = Number(inserted.rows[0]!.id);
    const blocker = await pool.connect();
    const completionPool = new Pool({ connectionString: database.url,
      application_name: "feedback-completion-lock-order" });
    let completing: Promise<unknown> | undefined;
    await pool.query("UPDATE review_feedback_control SET mode = 'disabled' WHERE id = 1");
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `postil:review-pr:${["71", String(prNumber)].join("\u001f")}`,
      ]);
      completing = completeJob(completionPool, { id, lockedBy: "lock-order-owner" });
      let waiting = false;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const state = await pool.query(`SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
            AND application_name = 'feedback-completion-lock-order'
            AND wait_event_type = 'Lock' AND wait_event = 'advisory'
        ) AS waiting`);
        if (state.rows[0].waiting) { waiting = true; break; }
        await Bun.sleep(10);
      }
      expect(waiting).toBe(true);
      await blocker.query("SELECT id FROM jobs WHERE id = $1 FOR UPDATE NOWAIT", [id]);
      await blocker.query("COMMIT");
      expect(await completing).toBe("coalesced");
    } finally {
      await blocker.query("ROLLBACK").catch(() => undefined);
      blocker.release();
      await Promise.allSettled([completing].filter((value) => value !== undefined));
      await completionPool.end();
      await pool.query("UPDATE review_feedback_control SET mode = 'enabled' WHERE id = 1");
    }
  }, 15_000);

  test("concurrent webhook admissions bound guard connections with a one-client pool", async () => {
    const pool = database.pool;
    const prNumber = 205;
    const review = await pool.query(`INSERT INTO reviews
      (repository_id, source_org_id, source_installation_id, source_github_installation_id, source_github_repo_id,
       source_repo_full_name, pr_number, head_sha, base_sha, status, author_github_id, author_login, finished_at)
      VALUES ($1, $2, $3, 81, 71, 'octo/repository', $4, $5, $6, 'completed', 51, 'maintainer', now()) RETURNING id`,
    [repositoryId, orgId, installationId, prNumber, headSha, baseSha]);
    await pool.query(`INSERT INTO finding_publications
      (review_id, finding_id, stable_identity, initial_state, current_state, github_comment_id)
      VALUES ($1, 'bounded-admission', true, 'inline', 'resolved', $2)`, [review.rows[0].id, String(rootId)]);
    await pool.query("UPDATE review_feedback_control SET mode = 'enabled' WHERE id = 1");
    const limitedPool = new Pool({ connectionString: database.url, max: 1, connectionTimeoutMillis: 3_000,
      application_name: "feedback-admission-bound" });
    const blocker = await pool.connect();
    let admissions: Promise<boolean[]> | undefined;
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`postil:feedback-poll:71:${prNumber}`]);
      const event = { ...identity, prNumber, rootCommentId: rootId,
        actor: { id: 51, login: "maintainer", type: "User" } };
      admissions = Promise.all(Array.from({ length: 12 }, () => admitReviewFeedbackEvent(event, limitedPool)));
      let waiting = false;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const state = await pool.query(`SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE datname = current_database() AND application_name = 'feedback-admission-bound'`);
        expect(state.rows[0].count).toBeLessThanOrEqual(1);
        const lock = await pool.query(`SELECT EXISTS (SELECT 1 FROM pg_locks lock
          JOIN pg_stat_activity activity ON activity.pid = lock.pid
          WHERE activity.datname = current_database() AND activity.application_name = 'feedback-admission-bound'
            AND lock.locktype = 'advisory' AND NOT lock.granted) AS waiting`);
        if (lock.rows[0].waiting) { waiting = true; break; }
        await Bun.sleep(10);
      }
      expect(waiting).toBe(true);
      await blocker.query("COMMIT");
      const results = await admissions;
      expect(results.filter(Boolean)).toHaveLength(1);
      const jobs = await pool.query("SELECT count(*)::int AS count FROM jobs WHERE kind = 'review-feedback-reconciliation' AND payload->>'prNumber' = $1", [String(prNumber)]);
      expect(jobs.rows[0].count).toBe(1);
    } finally {
      await blocker.query("ROLLBACK").catch(() => undefined);
      blocker.release();
      await admissions?.catch(() => undefined);
      await limitedPool.end();
    }
  }, 15_000);

  test("complete historical observations preserve exact admission, failure atomicity and actor limits", async () => {
    const pool = database.pool;
    const prNumber = 301;
    const payload = { githubRepoId: 72, installationId: 82, prNumber };
    const historyOrg = (await pool.query(`INSERT INTO organizations (slug, name, github_org_id)
      VALUES ('history-fixture', 'History fixture', 92) RETURNING id`)).rows[0].id;
    const historyInstallation = (await pool.query(`INSERT INTO installations
      (github_installation_id, org_id, account_login, account_type)
      VALUES (82, $1, 'octo', 'Organization') RETURNING id`, [historyOrg])).rows[0].id;
    const historyRepository = (await pool.query(`INSERT INTO repositories
      (installation_id, github_repo_id, full_name, enabled, private)
      VALUES ($1, 72, 'octo/history', true, false) RETURNING id`, [historyInstallation])).rows[0].id;
    const review = await pool.query(`INSERT INTO reviews
      (repository_id, source_org_id, source_installation_id, source_github_installation_id, source_github_repo_id,
       source_repo_full_name, pr_number, head_sha, base_sha, status, author_github_id, author_login, finished_at)
      VALUES ($1, $2, $3, 82, 72, 'octo/history', $4, $5, $6, 'completed', 51, 'maintainer', now()) RETURNING id`,
    [historyRepository, historyOrg, historyInstallation, prNumber, headSha, baseSha]);
    await pool.query(`INSERT INTO finding_publications
      (review_id, finding_id, stable_identity, initial_state, current_state, github_comment_id)
      SELECT $1, 'history-' || i, true, 'inline', 'resolved', ($2::bigint + i * 100)::text
      FROM generate_series(0, 99) i`, [review.rows[0].id, rootId]);
    await pool.query("UPDATE review_feedback_control SET mode = 'enabled' WHERE id = 1");
    const actor = { __typename: "User", databaseId: 51, login: "maintainer" };
    const root = (i: number) => ({ isResolved: false, resolvedBy: null as typeof actor | null,
      comments: { nodes: [{ databaseId: String(rootId + i * 100), author: { __typename: "Bot", login: "postil-dev[bot]" } }] as Array<Record<string, unknown>>,
        pageInfo: { hasNextPage: false } } });
    const comment = (i: number, id = 51, body = "The recovery procedure covers this path.") => ({
      databaseId: String(rootId + i * 100 + 1), author: { ...actor, databaseId: id, login: id === 51 ? "maintainer" : `visitor-${id}` }, body, updatedAt,
    });
    let nodes = Array.from({ length: 100 }, (_, i) => root(i));
    let failPage = false;
    const savedFetch = globalThis.fetch;
    const counts = async () => ({
      receipts: (await pool.query("SELECT count(*)::int AS n FROM review_feedback_requests WHERE pr_number = $1", [prNumber])).rows[0].n,
      jobs: (await pool.query("SELECT count(*)::int AS n FROM jobs WHERE kind = 'review-feedback' AND payload->>'prNumber' = $1", [String(prNumber)])).rows[0].n,
    });
    const poll = async () => (await pool.query("SELECT last_error, next_poll_at FROM review_feedback_polls WHERE github_repo_id = 72 AND pr_number = $1", [prNumber])).rows[0];
    const noAdmission = async (message: string, permanent = false) => {
      const before = await counts();
      const rejection = reconcileReviewFeedback(payload, pool);
      await expect(rejection).rejects.toThrow(message);
      expect(isPermanentJobError(await rejection.catch((error: unknown) => error))).toBe(permanent);
      expect(await counts()).toEqual(before);
      const state = await poll();
      expect(state.last_error).toContain(message);
      expect(state.next_poll_at.getTime()).toBeGreaterThan(Date.now());
    };
    try {
      globalThis.fetch = (async (_url, options) => {
        const cursor = JSON.parse(String(options!.body)).variables.cursor;
        const offset = cursor === null ? 0 : Number(cursor);
        if (failPage && offset > 0) return new Response(null, { status: 503 });
        return Response.json({ data: { repository: { databaseId: 72, nameWithOwner: "octo/history", pullRequest: {
          headRefOid: headSha, state: "OPEN", isDraft: false, reviewThreads: { nodes: nodes.slice(offset, offset + 50),
            pageInfo: { hasNextPage: offset + 50 < nodes.length, endCursor: String(offset + 50) } },
        } } } });
      }) as typeof fetch;
      await pool.query(`INSERT INTO review_feedback_polls (github_repo_id, pr_number, next_poll_at, last_error)
        VALUES (72, $1, now(), 'review feedback exceeds 20 published threads')`, [prNumber]);
      await reconcileReviewFeedback(payload, pool);
      expect(await counts()).toEqual({ receipts: 0, jobs: 0 });
      expect((await poll()).last_error).toBeNull();
      expect((await poll()).next_poll_at.getTime()).toBeGreaterThan(Date.now());

      nodes[99]!.comments.nodes.push(comment(99), { ...comment(99), databaseId: String(rootId + 9902) });
      nodes[98]!.isResolved = true;
      nodes[98]!.resolvedBy = actor;
      for (const [index, body] of ["Thanks!", "@postil review", "@postil approve history-2", "@postil dismiss history-3"].entries()) {
        nodes[index]!.comments.nodes.push(comment(index, 100 + index, body));
      }
      nodes[4]!.comments.nodes.push(comment(4, 104));
      const expected = { version: 1 as const, repository: "octo/history", prNumber, headSha, threads: [
        { findingId: "history-98", rootCommentId: rootId + 9800, resolved: true, comments: [] },
        { findingId: "history-99", rootCommentId: rootId + 9900, resolved: false, comments: [
          { commentId: rootId + 9901, author: { id: 51, login: "maintainer" }, body: comment(99).body, updatedAt },
          { commentId: rootId + 9902, author: { id: 51, login: "maintainer" }, body: comment(99).body, updatedAt },
        ] },
      ] };
      let seed = 71;
      for (let trial = 0; trial < 8; trial++) {
        for (let i = nodes.length - 1; i > 0; i--) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          const j = seed % (i + 1);
          [nodes[i], nodes[j]] = [nodes[j]!, nodes[i]!];
        }
        for (const node of nodes) node.comments.nodes.splice(1, node.comments.nodes.length - 1, ...node.comments.nodes.slice(1).reverse());
        await Promise.all(Array.from({ length: 3 }, () => reconcileReviewFeedback(payload, pool)));
        expect(await counts()).toEqual({ receipts: 1, jobs: 1 });
        const job = (await pool.query("SELECT payload FROM jobs WHERE kind = 'review-feedback' AND payload->>'prNumber' = $1", [String(prNumber)])).rows[0].payload;
        expect(serializeReviewFeedback(job.reviewFeedback)).toBe(serializeReviewFeedback(expected));
        expect(job.trigger.feedbackDigest).toBe(reviewFeedbackDigest(expected));
      }
      await pool.query("UPDATE jobs SET status = 'done' WHERE status = 'queued' AND payload->>'prNumber' <> $1", [String(prNumber)]);
      const claimed = await claimJob(pool, "history-consumer", ["review-feedback"]);
      expect(claimed?.payload.prNumber).toBe(prNumber);
      const directory = await mkdtemp(join(tmpdir(), "postil-feedback-"));
      try {
        const path = join(directory, "feedback.json");
        expect(await writeReviewFeedbackFile(path, claimed!.payload as ReviewJobPayload)).toBe(true);
        expect(await readFile(path, "utf8")).toBe(serializeReviewFeedback(expected));
      } finally { await rm(directory, { recursive: true }); }
      expect(await completeJob(pool, { id: claimed!.id, lockedBy: "history-consumer" })).toBe("done");

      nodes = Array.from({ length: 100 }, (_, i) => root(i));
      nodes[0]!.comments.nodes.push(comment(0));
      failPage = true;
      await noAdmission("HTTP 503");
      failPage = false;
      nodes[99]!.comments.pageInfo.hasNextPage = true;
      await noAdmission("published thread is incomplete");
      nodes[99]!.comments.pageInfo.hasNextPage = false;
      nodes[99] = nodes[0]!;
      await noAdmission("thread identity is invalid", true);
      nodes = Array.from({ length: 100 }, (_, i) => root(i));
      for (let i = 0; i < 21; i++) nodes[i]!.comments.nodes.push(comment(i, 100 + i));
      nodes[99]!.comments.nodes.push(comment(99));
      await noAdmission("exceeds 20 human actors");
      nodes = Array.from({ length: 21 }, (_, i) => ({ ...root(i), isResolved: true, resolvedBy: actor }));
      await noAdmission("exceeds 20 actionable threads", true);
      for (const [threads, replies, body, error] of [
        [1, 1, "λ".repeat(2049), "reply body exceeds 4 KiB"],
        [8, 17, "Evidence.", "exceeds 128 comments"],
        [8, 1, "x".repeat(4096), "exceeds 32 KiB"],
      ] as const) {
        nodes = Array.from({ length: threads }, (_, i) => root(i));
        for (const [i, node] of nodes.entries()) for (let j = 0; j < replies; j++) {
          node.comments.nodes.push({ ...comment(i, 51, body), databaseId: String(rootId + i * 100 + j + 1) });
        }
        await noAdmission(error, true);
      }
      nodes = Array.from({ length: 100 }, (_, i) => root(i));
      nodes[99]!.comments.nodes.push(comment(99));
      authority = "unavailable";
      await noAdmission("actor authority is unavailable");
      authority = "authorized";

      // Interrupt each admission stage and observe real PostgreSQL rollback before retrying.
      const before = await counts();
      for (const point of ["INSERT INTO review_feedback_requests", "FROM jobs", "INSERT INTO jobs"]) {
        const failingPool = new Proxy(pool, { get(target, property) {
          if (property !== "connect") {
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
          }
          return async () => {
            const client = await target.connect();
            return new Proxy(client, { get(connection, key) {
              const value = Reflect.get(connection, key);
              if (key === "query") return (sql: string, ...args: unknown[]) => {
                if (sql.includes(point)) throw new Error("fixture transaction failure");
                return Reflect.apply(connection.query, connection, [sql, ...args]);
              };
              return typeof value === "function" ? value.bind(connection) : value;
            } });
          };
        } });
        await expect(reconcileReviewFeedback(payload, failingPool)).rejects.toThrow("fixture transaction failure");
        expect(await counts()).toEqual(before);
      }
      await reconcileReviewFeedback(payload, pool);
      expect(await counts()).toEqual({ receipts: before.receipts + 1, jobs: before.jobs + 1 });
    } finally { authority = "authorized"; globalThis.fetch = savedFetch; }
  }, 30_000);
});
