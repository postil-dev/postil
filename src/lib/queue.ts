import type { Pool, PoolClient } from "pg";

import { readNonNegativeIntEnv, readPositiveIntEnv } from "@/lib/env";
import { redactAndTruncate } from "@/lib/redact";
import type { ReviewTriggerContext } from "@/lib/review-trigger";
import {
  appendPreparedReceiptBatch,
  claimEvent,
  transitionReceiptClaim,
  prepareClosedJobReceipts,
  type ReceiptClaim,
  type ReviewClaimLease,
} from "@/lib/job-attempt-receipts";
import type { ReviewFeedbackContext } from "@/lib/review-feedback";

/**
 * Postgres-native job queue.
 *
 * Claim semantics: a single-row SELECT ... FOR UPDATE SKIP LOCKED inside a
 * transaction, flipping the row to `running` before commit. Two workers can
 * never claim the same job; a crashed worker's lock dies with its
 * connection and the row stays `running` until the watchdog reschedules it.
 *
 * Fairness: a claim skips a `review` or `respond` job whose organization
 * already runs `WORKER_PER_ORG_CONCURRENCY` such jobs, which reduces how much
 * of the worker fleet one organization opening many pull requests at once
 * occupies. The cap is best-effort: concurrent claim loops read the running
 * count before any of them commits, so an organization can exceed the cap by up
 * to the number of claim loops. Jobs of other kinds and jobs without an
 * organization carry no cap. A cap of 0 disables the limit.
 *
 * Retry: exponential backoff (30s * 2^attempts, capped at 15 min). A job
 * that exhausts maxAttempts is marked `failed` permanently.
 */

export interface ClaimedJob {
  receiptClaim?: ReceiptClaim;
  id: number;
  kind: string;
  payload: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
  createdAt: Date;
  lockedAt: Date;
  /**
   * The worker id this claim was locked under. failJob/completeJob scope their
   * UPDATEs by this value so a stalled-then-re-claimed job (watchdog requeue +
   * re-claim by another worker) is not clobbered by the original owner's late
   * call: only the current lock holder can transition the row.
   */
  lockedBy: string;
}

/** Stage two: a full CLI review with exact thread evidence and publication recovery. */
export const FEEDBACK_REVIEW_JOB_KIND = "review-feedback";

export interface ReviewJobPayload extends Record<string, unknown> {
  installationId: number; // GitHub installation id
  sourceInstallationId?: number;
  sourceOrgId?: number;
  githubRepoId: number;
  repoFullName: string;
  repositoryPrivate?: boolean;
  prNumber: number;
  authorGithubId?: number;
  authorLogin?: string;
  headSha: string;
  baseSha: string;
  sourceDeliveryId?: string;
  /** Optional only for jobs queued by an older release during a rolling deploy. */
  trigger?: ReviewTriggerContext;
  /** Use the complete base-to-head diff even when a completed baseline exists. */
  forceFullReview?: boolean;
  /** Exact authorized conversation snapshot consumed by the review CLI. */
  reviewFeedback?: ReviewFeedbackContext;
  /** Durable pointer written after the CLI result and publication receipt are staged. */
  recoveryReviewId?: number;
  /** Private marker that prevents a web-process queue drain from claiming a rehearsal recovery. */
  privateWorkerRehearsalNonce?: string;
}

export const COALESCED_REVIEW_PAYLOAD_KEY = "_postilCoalescedReviewPayload";

async function lockFeedbackControl(client: PoolClient): Promise<boolean> {
  const { feedbackModeEnabled } = await import("@/lib/review-feedback");
  const result = await client.query<{ mode: string }>(
    "SELECT mode FROM review_feedback_control WHERE id = 1 FOR SHARE",
  );
  return feedbackModeEnabled(result.rows);
}

async function withFeedbackControl<T>(
  pool: Pool,
  operation: (client: PoolClient, enabled: boolean) => Promise<T>,
): Promise<T> {
  const ownsTransaction = !("release" in pool);
  const client = ownsTransaction ? await pool.connect() : pool as unknown as PoolClient;
  try {
    if (ownsTransaction) await client.query("BEGIN");
    const enabled = await lockFeedbackControl(client);
    const result = await operation(client, enabled);
    if (ownsTransaction) await client.query("COMMIT");
    return result;
  } catch (error) {
    if (ownsTransaction) await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    if (ownsTransaction) client.release();
  }
}

type StoredReviewJobPayload = ReviewJobPayload & {
  [COALESCED_REVIEW_PAYLOAD_KEY]?: ReviewJobPayload;
};

/** An @postil mention on a PR or issue the bot should reply to. */
export interface RespondJobPayload extends Record<string, unknown> {
  installationId: number;
  sourceInstallationId?: number;
  sourceOrgId?: number;
  githubRepoId?: number;
  repoFullName: string;
  repositoryPrivate?: boolean;
  number: number; // PR or issue number
  isPr: boolean;
  sourceHeadSha?: string;
  comment: string; // the maintainer's message text
  // "path:line" anchor when the mention is a PR review comment, so the bot
  // knows which code the question is about.
  commentAnchor?: string;
  /** Bounded Postil-authored root comment for a clarification reply. */
  threadContext?: string;
  /** Root review-comment id used to keep success and failure replies in-thread. */
  replyToReviewCommentId?: number;
  sourceDeliveryId?: string;
  trigger?: {
    source: "github_mention";
    webhookDeliveryId: string;
    webhookEvent: "issue_comment" | "pull_request_review_comment" | "issues";
    webhookAction: "created" | "opened";
    sourceCommentId?: number;
    sourceUrl?: string;
    requestedByGithubId?: number;
    requestedByLogin?: string;
  };
}

/** A fixed webhook reply delivered through the marker-reconciled comment path. */
export interface WebhookCommentJobPayload extends Record<string, unknown> {
  installationId: number;
  sourceInstallationId?: number;
  sourceOrgId?: number;
  githubRepoId?: number;
  repoFullName: string;
  number: number;
  isPr: boolean;
  sourceHeadSha?: string;
  body: string;
  sourceDeliveryId: string;
}

/** Idempotent acknowledgement of an admitted GitHub conversation request. */
export interface GithubReactionJobPayload extends Record<string, unknown> {
  installationId: number;
  sourceInstallationId: number;
  sourceOrgId: number;
  githubRepoId: number;
  repoFullName: string;
  commentId: number;
  commentKind: "issue_comment" | "pull_request_review_comment";
  content: "+1" | "eyes";
  sourceDeliveryId: string;
}

export const HOSTED_PROVIDER_KEY_LIFECYCLE_JOB_KIND =
  "hosted-provider-key-lifecycle" as const;

/** Reconcile one organization's managed provider key against current entitlement state. */
export interface HostedProviderKeyLifecycleJobPayload extends Record<
  string,
  unknown
> {
  orgId: number;
  releaseSha: string;
}

export function hostedProviderKeyLifecycleJobPayload(
  orgId: number,
  releaseSha: string,
): HostedProviderKeyLifecycleJobPayload {
  if (!Number.isSafeInteger(orgId) || orgId <= 0) {
    throw new Error(
      "hosted provider key lifecycle job requires a positive organization id",
    );
  }
  const normalizedReleaseSha = releaseSha.trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(normalizedReleaseSha)) {
    throw new Error("hosted provider key lifecycle job requires a release SHA");
  }
  return { orgId, releaseSha: normalizedReleaseSha };
}

export interface ExternalSideEffectLease {
  receiptClaim?: ReceiptClaim;
  id: number;
  lockedBy: string;
  lockedAt: Date;
}

/** Verify a queue claim without retaining a row or connection lock. */
export async function externalSideEffectLeaseActive(
  pool: Pick<Pool, "query">,
  lease: ExternalSideEffectLease,
): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1
       FROM jobs
      WHERE id = $1
        AND status = 'running'
        AND locked_by = $2
        AND locked_at = $3
        AND ($4::bigint IS NULL OR active_claim_receipt_id = $4::bigint)
      LIMIT 1`,
    [lease.receiptClaim?.jobId ?? lease.id, lease.lockedBy, lease.lockedAt, lease.receiptClaim?.receiptId ?? null],
  );
  return (result.rowCount ?? 0) === 1;
}

/** Revoke every publication path bound to one exact pull request identity. */
export async function cancelPullRequestPublication(
  pool: Pick<Pool, "query">,
  input: {
    installationId: number;
    sourceInstallationId: number;
    sourceOrgId: number;
    githubRepoId: number;
    repoFullName: string;
    prNumber: number;
  },
): Promise<number> {
  const run = async (client: Pick<Pool, "query">, qualified: boolean) => {
    if (qualified) await client.query(`SELECT id FROM jobs
      WHERE status IN ('queued', 'running') AND kind IN ('review', 'review-feedback')
        AND payload->>'installationId' = $1 AND payload->>'sourceInstallationId' = $2
        AND payload->>'sourceOrgId' = $3 AND payload->>'githubRepoId' = $4
        AND lower(payload->>'repoFullName') = lower($5)
        AND (payload->>'prNumber')::integer = $6 ORDER BY id FOR UPDATE`,
      [String(input.installationId), String(input.sourceInstallationId), String(input.sourceOrgId),
        String(input.githubRepoId), input.repoFullName, input.prNumber]);
    const result = await client.query(
      `WITH matching_jobs AS MATERIALIZED (
         SELECT id
           FROM jobs
          WHERE kind IN ('review', 'review-feedback', 'respond', 'respond-failure-comment', 'webhook-comment')
            AND status IN ('queued', 'running')
            AND payload->>'installationId' = $1::text
            AND payload->>'sourceInstallationId' = $2::text
            AND payload->>'sourceOrgId' = $3::text
            AND payload->>'githubRepoId' = $4::text
            AND lower(payload->>'repoFullName') = lower($5)
            AND COALESCE((payload->>'prNumber')::integer, (payload->>'number')::integer) = $6
            AND COALESCE((payload->>'isPr')::boolean, kind IN ('review', 'review-feedback'))
       ), cancelled_deliveries AS (
         UPDATE respond_deliveries delivery
            SET state = 'cancelled',
                publication_lease_id = NULL,
                publication_lease_expires_at = NULL,
                delivery_lease_expires_at = NULL,
                cancelled_at = now(),
                updated_at = now()
          WHERE delivery.source_github_installation_id = $1::bigint
            AND delivery.source_installation_id = $2::bigint
            AND delivery.source_org_id = $3::bigint
            AND delivery.source_github_repo_id = $4::bigint
            AND lower(delivery.repo_full_name) = lower($5)
            AND delivery.issue_number = $6
            AND delivery.is_pr
            AND delivery.state IN ('prepared', 'delivering')
        RETURNING delivery.job_id
       ), delivery_jobs AS (
         SELECT job.id
           FROM jobs job
           JOIN cancelled_deliveries delivery
             ON job.kind = 'respond-delivery'
            AND job.payload->>'respondJobId' = delivery.job_id::text
          WHERE job.status IN ('queued', 'running')
       ), terminal_ids AS (
         SELECT id FROM matching_jobs
         UNION SELECT id FROM delivery_jobs
       )
       UPDATE jobs job
          SET status = 'done', locked_at = NULL, locked_by = NULL,
              last_error = 'pull request closed'
        WHERE job.id IN (SELECT id FROM terminal_ids)
          AND job.status IN ('queued', 'running') RETURNING job.id::text`,
      [
        String(input.installationId),
        String(input.sourceInstallationId),
        String(input.sourceOrgId),
        String(input.githubRepoId),
        input.repoFullName,
        input.prNumber,
      ],
    );
    if (qualified) {
      const events = await prepareClosedJobReceipts(client, result.rows.map((r) => String(r.id)), "cancelled");
      await appendPreparedReceiptBatch(client, events);
    }
    return result.rowCount ?? 0;
  };
  if (!("connect" in pool) || !("totalCount" in pool)) return run(pool, false);
  const client = await (pool as Pool).connect();
  try {
    await client.query("BEGIN");
    const count = await run(client, true);
    await client.query("COMMIT");
    return count;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

export interface RespondDeliveryJobPayload extends Record<string, unknown> {
  respondJobId: number;
}

export interface RespondFailureCommentJobPayload extends RespondJobPayload {
  respondJobId: number;
}

export interface CheckRunCleanupJobPayload extends Record<string, unknown> {
  installationId: number;
  repoFullName: string;
  advisoryCheckRunId: number | null;
  gateCheckRunId: number | null;
  headSha?: string;
  advisoryCheckExternalId?: string;
  gateCheckExternalId?: string;
  advisoryCheckRunMayExist?: boolean;
  gateCheckRunMayExist?: boolean;
  message: string;
  detailsUrl?: string;
  intent?: "fail" | "neutralize";
  publicationIncomplete?: boolean;
  coverageCapacity?: { unreviewedHunks: number };
}

export interface GateEnforcementSweepJobPayload extends Record<string, unknown> {
  scopeKey: string;
  orgId?: number;
  afterRepositoryId?: number;
  requestedAt: string;
}

export type GateEnforcementSweepStatus = "queued" | "running" | "done" | "failed";

export async function enqueueGateEnforcementSweepOnce(
  pool: Pool,
  input: { orgId?: number; minIntervalMs?: number } = {},
): Promise<number | null> {
  const scopeKey = input.orgId === undefined ? "global" : `org:${input.orgId}`;
  const payload: GateEnforcementSweepJobPayload = {
    scopeKey,
    ...(input.orgId === undefined ? {} : { orgId: input.orgId }),
    requestedAt: new Date().toISOString(),
  };
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [`postil:gate-enforcement-sweep:${scopeKey}`],
    );
    const result = await client.query<{ id: string }>(
      `INSERT INTO jobs (kind, payload, status, run_after, max_attempts)
       SELECT 'gate-enforcement-sweep', $1::jsonb, 'queued', now(), 20
       WHERE NOT EXISTS (
         SELECT 1 FROM jobs
         WHERE kind = 'gate-enforcement-sweep'
           AND payload->>'scopeKey' = $3
           AND (
             status IN ('queued', 'running')
             OR ($2::bigint IS NOT NULL AND created_at >= now() - ($2 || ' milliseconds')::interval)
           )
       )
       RETURNING id`,
      [JSON.stringify(payload), input.minIntervalMs ?? null, scopeKey],
    );
    await client.query("COMMIT");
    return result.rows[0] ? Number(result.rows[0].id) : null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function findActiveGateEnforcementSweep(
  pool: Pick<Pool, "query">,
  orgId: number,
): Promise<number | null> {
  const result = await pool.query<{ id: string }>(
    `SELECT id FROM jobs
      WHERE kind = 'gate-enforcement-sweep'
        AND status IN ('queued', 'running')
        AND payload->>'scopeKey' = $1
      ORDER BY id LIMIT 1`,
    [`org:${orgId}`],
  );
  return result.rows[0] ? Number(result.rows[0].id) : null;
}

export async function getGateEnforcementSweepStatus(
  pool: Pick<Pool, "query">,
  input: { jobId: number; orgId: number },
): Promise<GateEnforcementSweepStatus | null> {
  if (!Number.isInteger(input.jobId) || input.jobId <= 0) return null;
  const result = await pool.query<{ status: GateEnforcementSweepStatus }>(
    `SELECT status FROM jobs
      WHERE id = $1
        AND kind = 'gate-enforcement-sweep'
        AND payload->>'scopeKey' = $2
        AND status IN ('queued', 'running', 'done', 'failed')
      LIMIT 1`,
    [input.jobId, `org:${input.orgId}`],
  );
  return result.rows[0]?.status ?? null;
}

export interface WebhookDispatchJobPayload extends Record<string, unknown> {
  deliveryId: string;
}

export interface StoredWebhookDelivery {
  deliveryId: string;
  event: string;
  action: string | null;
  payload: unknown;
}

/** A dispatch job refers to inbox state that cannot become valid through retry. */
export class WebhookDeliveryStateError extends Error {
  override name = "WebhookDeliveryStateError";
}

const BOUNDED_JOB_RETRY = Symbol.for("postil.bounded-job-retry");

/** Retryable ambiguity whose caller owns a finite evaluation budget. */
export class BoundedJobRetryError extends Error {
  readonly [BOUNDED_JOB_RETRY] = true;
  override name = "BoundedJobRetryError";
}

/** Structural marker survives module duplication in bundled worker runtimes. */
export function isBoundedJobRetryError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    Reflect.get(error, BOUNDED_JOB_RETRY) === true
  );
}

const PERMANENT_JOB_ERROR = Symbol.for("postil.permanent-job-error");

/** Deterministic job failure that must not consume the queue retry budget. */
export class PermanentJobError extends Error {
  readonly [PERMANENT_JOB_ERROR] = true;
  override name = "PermanentJobError";
}

/** Structural marker survives module duplication in bundled worker runtimes. */
export function isPermanentJobError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    Reflect.get(error, PERMANENT_JOB_ERROR) === true
  );
}

/**
 * Commit a signed GitHub delivery and its dispatch job together. The advisory
 * transaction lock serializes concurrent attempts for one delivery without
 * holding a database connection while the event is processed. A manual
 * redelivery revives an incomplete delivery after its prior job exhausts.
 */
export async function acceptWebhookDelivery(
  pool: Pool,
  input: StoredWebhookDelivery,
): Promise<"queued" | "inflight" | "duplicate"> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `postil:webhook-delivery:${input.deliveryId}`,
    ]);
    const existing = await client.query<{ completed_at: Date | null }>(
      `SELECT completed_at FROM webhook_deliveries WHERE delivery_id = $1`,
      [input.deliveryId],
    );
    if (existing.rows[0]?.completed_at) {
      await client.query("COMMIT");
      return "duplicate";
    }
    if (existing.rowCount === 0) {
      await client.query(
        `INSERT INTO webhook_deliveries (delivery_id, event, action, payload, completed_at)
         VALUES ($1, $2, $3, $4::jsonb, NULL)`,
        [input.deliveryId, input.event, input.action, JSON.stringify(input.payload)],
      );
    }

    const active = await client.query<{ id: string }>(
      `SELECT id
         FROM jobs
        WHERE kind = 'webhook-dispatch'
          AND status IN ('queued', 'running')
          AND payload->>'deliveryId' = $1
        LIMIT 1`,
      [input.deliveryId],
    );
    if ((active.rowCount ?? 0) > 0) {
      await client.query("COMMIT");
      return "inflight";
    }
    if (active.rowCount === 0) {
      await client.query(
        `INSERT INTO jobs (kind, payload, status, run_after, max_attempts)
         VALUES ('webhook-dispatch', jsonb_build_object('deliveryId', $1::text), 'queued', now(), 5)`,
        [input.deliveryId],
      );
    }
    await client.query("COMMIT");
    return "queued";
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function loadWebhookDelivery(
  pool: Pool,
  deliveryId: string,
): Promise<StoredWebhookDelivery | null> {
  const result = await pool.query<{
    event: string;
    action: string | null;
    payload: unknown;
    completed_at: Date | null;
  }>(
    `SELECT event, action, payload, completed_at
       FROM webhook_deliveries
      WHERE delivery_id = $1`,
    [deliveryId],
  );
  const row = result.rows[0];
  if (!row) throw new WebhookDeliveryStateError(`webhook delivery ${deliveryId} is missing`);
  if (row.completed_at) return null;
  if (row.payload === null) {
    throw new WebhookDeliveryStateError(
      `webhook delivery ${deliveryId} has no dispatch payload`,
    );
  }
  return {
    deliveryId,
    event: row.event,
    action: row.action,
    payload: row.payload,
  };
}

/** Clear retained payload data only after every dispatch side effect succeeds. */
export async function completeWebhookDelivery(pool: Pool, deliveryId: string): Promise<void> {
  const result = await pool.query(
    `UPDATE webhook_deliveries
        SET payload = NULL, completed_at = now()
      WHERE delivery_id = $1 AND completed_at IS NULL`,
    [deliveryId],
  );
  if ((result.rowCount ?? 0) !== 1) {
    throw new Error(`webhook delivery ${deliveryId} could not be completed`);
  }
}

export const WEBHOOK_DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const WEBHOOK_DELIVERY_RETENTION_BATCH_SIZE = 1_000;

/** Delete one bounded batch of completed delivery ids after the dedupe window. */
export async function pruneCompletedWebhookDeliveries(
  pool: Pool,
  options: {
    now?: Date;
    retentionMs?: number;
    batchSize?: number;
  } = {},
): Promise<number> {
  const now = options.now ?? new Date();
  const retentionMs = options.retentionMs ?? WEBHOOK_DELIVERY_RETENTION_MS;
  const batchSize = options.batchSize ?? WEBHOOK_DELIVERY_RETENTION_BATCH_SIZE;
  if (!Number.isSafeInteger(retentionMs) || retentionMs <= 0) {
    throw new Error("webhook delivery retention must be a positive safe integer");
  }
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0 || batchSize > 10_000) {
    throw new Error("webhook delivery retention batch size must be in 1..10000");
  }

  const cutoff = new Date(now.getTime() - retentionMs);
  const result = await pool.query(
    `WITH expired AS (
       SELECT ctid
         FROM webhook_deliveries
        WHERE completed_at IS NOT NULL AND completed_at < $1
        ORDER BY completed_at
        LIMIT $2
        FOR UPDATE SKIP LOCKED
     )
     DELETE FROM webhook_deliveries AS delivery
      USING expired
      WHERE delivery.ctid = expired.ctid`,
    [cutoff, batchSize],
  );
  return result.rowCount ?? 0;
}

export async function enqueueJob(
  pool: Pool,
  kind: string,
  payload: Record<string, unknown>,
  opts: { runAfter?: Date; maxAttempts?: number } = {},
): Promise<number> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO jobs (kind, payload, status, run_after, max_attempts)
     VALUES ($1, $2, 'queued', COALESCE($3, now()), COALESCE($4, 3))
     RETURNING id`,
    [kind, JSON.stringify(payload), opts.runAfter ?? null, opts.maxAttempts ?? null],
  );
  const row = result.rows[0];
  if (!row) throw new Error("job insert returned no row");
  return Number(row.id);
}

/** Enqueue one model-generated response for one signed webhook delivery. */
export async function enqueueRespondJobOnce(
  pool: Pool,
  payload: RespondJobPayload,
): Promise<number | null> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO jobs (kind, payload, status, run_after, max_attempts)
     VALUES ('respond', $1, 'queued', now(), 2)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [JSON.stringify(payload)],
  );
  return result.rows[0] ? Number(result.rows[0].id) : null;
}

/** Serialize the rolling cap check with response admission. */
export async function enqueueRespondJobWithinHourlyCap(
  pool: Pool,
  payload: RespondJobPayload,
  hourlyCap: number,
): Promise<{ id: number | null; rateLimited: boolean }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `postil:respond-rate:${payload.installationId}`,
    ]);
    if (payload.sourceDeliveryId) {
      const existing = await client.query(
        `SELECT 1 FROM jobs
          WHERE kind = 'respond'
            AND payload->>'sourceDeliveryId' = $1
          LIMIT 1`,
        [payload.sourceDeliveryId],
      );
      if ((existing.rowCount ?? 0) > 0) {
        await client.query("COMMIT");
        return { id: null, rateLimited: false };
      }
    }
    const count = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM jobs
        WHERE kind = 'respond'
          AND created_at >= now() - interval '1 hour'
          AND payload->>'installationId' = $1`,
      [String(payload.installationId)],
    );
    if (Number(count.rows[0]?.count ?? 0) >= hourlyCap) {
      await client.query("COMMIT");
      return { id: null, rateLimited: true };
    }
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO jobs (kind, payload, status, run_after, max_attempts)
       VALUES ('respond', $1, 'queued', now(), 2)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [JSON.stringify(payload)],
    );
    await client.query("COMMIT");
    return {
      id: inserted.rows[0] ? Number(inserted.rows[0].id) : null,
      rateLimited: false,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Enqueue one reaction for one signed webhook delivery. The lifetime lookup,
 * serialized by an advisory lock, covers terminal jobs too: a redelivery must
 * not recreate an external side effect after its first job completes.
 */
export async function enqueueGithubReactionJobOnce(
  pool: Pool,
  payload: GithubReactionJobPayload,
): Promise<number | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `postil:github-reaction:${payload.sourceDeliveryId}`,
    ]);
    const result = await client.query<{ id: string }>(
      `INSERT INTO jobs (kind, payload, status, run_after, max_attempts)
       SELECT 'github-reaction', $1::jsonb, 'queued', now(), 3
       WHERE NOT EXISTS (
         SELECT 1
           FROM jobs
          WHERE kind = 'github-reaction'
            AND payload->>'sourceDeliveryId' = $2
       )
       RETURNING id`,
      [JSON.stringify(payload), payload.sourceDeliveryId],
    );
    await client.query("COMMIT");
    return result.rows[0] ? Number(result.rows[0].id) : null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Atomically retain the newest review intent for an exact repository, PR, and
 * head. Unstarted queued work is upgraded in place. Running work and staged
 * publication recovery retain one coalesced rerun payload on the owning job.
 */
export async function enqueueReviewJobOnce(
  pool: Pool,
  payload: ReviewJobPayload,
): Promise<number | null> {
  if (!Number.isSafeInteger(payload.githubRepoId) || payload.githubRepoId <= 0) {
    throw new TypeError("review job requires a positive GitHub repository ID");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (payload.reviewFeedback || payload.trigger?.source === "finding_feedback") {
      if (!await lockFeedbackControl(client)) {
        await client.query("ROLLBACK");
        return null;
      }
    }
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `postil:review-pr:${[String(payload.githubRepoId), String(payload.prNumber)].join("\u001f")}`,
    ]);
    // Serialize with writers from releases that still key the active-review
    // lock by repository name. The database trigger independently enforces the
    // stable repository-ID identity for every writer during the rollout.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `postil:active-review:${[
        payload.repoFullName,
        String(payload.prNumber),
        payload.headSha,
      ].join("\u001f")}`,
    ]);
    if (payload.reviewFeedback) {
      const { reviewFeedbackDigest } = await import("@/lib/review-feedback");
      const digest = reviewFeedbackDigest(payload.reviewFeedback);
      if (!Number.isSafeInteger(payload.sourceOrgId) || payload.sourceOrgId! <= 0 ||
          payload.reviewFeedback.repository !== payload.repoFullName ||
          payload.reviewFeedback.prNumber !== payload.prNumber || payload.reviewFeedback.headSha !== payload.headSha) {
        throw new Error("review feedback queue identity is invalid");
      }
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `postil:review-feedback-org:${payload.sourceOrgId}`,
      ]);
      const admitted = await client.query(`
        INSERT INTO review_feedback_requests (github_repo_id, pr_number, head_sha, digest, org_id)
        SELECT $1, $2, $3, $4, $5
         WHERE (SELECT count(*) FROM review_feedback_requests
                 WHERE github_repo_id = $1 AND pr_number = $2 AND created_at > now() - interval '1 hour') < 6
           AND (SELECT count(*) FROM review_feedback_requests
                 WHERE org_id = $5 AND created_at > now() - interval '1 hour') < 24
        ON CONFLICT DO NOTHING RETURNING digest`,
      [payload.githubRepoId, payload.prNumber, payload.headSha, digest, payload.sourceOrgId]);
      if (!admitted.rowCount) {
        await client.query("COMMIT");
        return null;
      }
    }
    // Claims and retries lock the row before the trigger takes the stable
    // identity lock. Let the trigger take it in that same order here.
    let active = await selectActiveReviewJob(client, payload);
    if (!active) {
      await client.query("SAVEPOINT review_insert");
      const result = await client.query<{ id: string }>(
        `INSERT INTO jobs (kind, payload, status, run_after, max_attempts)
         VALUES (CASE WHEN $1::jsonb ? 'reviewFeedback' THEN 'review-feedback' ELSE 'review' END, $1, 'queued', now(), 3)
         RETURNING id`,
        [JSON.stringify(withoutCoalescedReviewPayload(payload))],
      );
      if (result.rows[0]) {
        await client.query("COMMIT");
        return Number(result.rows[0].id);
      }
      // A retry can replace the row while SELECT FOR UPDATE waits. Its
      // successor is invisible to that snapshot, but suppresses our insert.
      // Release the trigger lock before following the successor.
      await client.query("ROLLBACK TO SAVEPOINT review_insert");
      active = await selectActiveReviewJob(client, payload);
      if (!active) throw new Error("concurrent review successor disappeared during enqueue");
    }

    const preserveActivePayload = active.status === "running" || active.payload.recoveryReviewId !== undefined;
    const previous =
      preserveActivePayload
        ? (active.payload[COALESCED_REVIEW_PAYLOAD_KEY] ?? active.payload)
        : active.payload;
    const merged = mergeReviewJobPayload(previous, payload);
    if (
      !preserveActivePayload &&
      !sameReviewPublicationIdentity(active.payload, merged)
    ) {
      const replacement = await client.query<{ id: string }>(
        `WITH retired AS (
           UPDATE jobs
              SET status = 'done', locked_at = NULL, locked_by = NULL,
                  last_error = 'superseded by newer same-head review metadata'
            WHERE id = $1 AND status = 'queued'
          RETURNING id, max_attempts
         )
         INSERT INTO jobs (kind, payload, status, run_after, max_attempts)
         SELECT CASE WHEN $2::jsonb ? 'reviewFeedback' THEN 'review-feedback' ELSE 'review' END, $2, 'queued', now(), max_attempts FROM retired
         RETURNING id`,
        [active.id, JSON.stringify(merged)],
      );
      await client.query("COMMIT");
      return replacement.rows[0] ? Number(replacement.rows[0].id) : null;
    }
    const stored: StoredReviewJobPayload =
      preserveActivePayload
        ? { ...active.payload, [COALESCED_REVIEW_PAYLOAD_KEY]: merged }
        : merged;
    const updated = await client.query<{ id: string }>(
      `UPDATE jobs
          SET payload = $2
        WHERE id = $1 AND status = $3
          AND payload IS DISTINCT FROM $2::jsonb
        RETURNING id`,
      [active.id, JSON.stringify(stored), active.status],
    );
    await client.query("COMMIT");
    return updated.rows[0] ? Number(updated.rows[0].id) : null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function selectActiveReviewJob(
  client: Pick<PoolClient, "query">,
  payload: ReviewJobPayload,
): Promise<{
  id: number;
  status: "queued" | "running";
  payload: StoredReviewJobPayload;
} | null> {
  const result = await client.query<{
    id: string;
    status: "queued" | "running";
    payload: StoredReviewJobPayload;
  }>(
    `SELECT id, status, payload
       FROM jobs
      WHERE kind IN ('review', 'review-feedback')
        AND status IN ('queued', 'running')
        AND (
          payload->>'githubRepoId' = $1
          OR (NOT payload ? 'githubRepoId' AND payload->>'repoFullName' = $2)
        )
        AND payload->>'prNumber' = $3
        AND payload->>'headSha' = $4
      ORDER BY CASE WHEN status = 'running' THEN 0 ELSE 1 END, id
      FOR UPDATE
      LIMIT 1`,
    [
      String(payload.githubRepoId),
      payload.repoFullName,
      String(payload.prNumber),
      payload.headSha,
    ],
  );
  const row = result.rows[0];
  return row
    ? { id: Number(row.id), status: row.status, payload: row.payload }
    : null;
}

function sameReviewPublicationIdentity(
  left: ReviewJobPayload,
  right: ReviewJobPayload,
): boolean {
  return left.installationId === right.installationId &&
    left.sourceOrgId === right.sourceOrgId &&
    left.sourceInstallationId === right.sourceInstallationId &&
    left.githubRepoId === right.githubRepoId &&
    left.repoFullName === right.repoFullName &&
    left.prNumber === right.prNumber &&
    left.headSha === right.headSha &&
    left.baseSha === right.baseSha;
}

function withoutCoalescedReviewPayload(payload: ReviewJobPayload): ReviewJobPayload {
  const { [COALESCED_REVIEW_PAYLOAD_KEY]: _pending, ...clean } =
    payload as StoredReviewJobPayload;
  return clean as ReviewJobPayload;
}

function mergeReviewJobPayload(
  previous: ReviewJobPayload,
  incoming: ReviewJobPayload,
): ReviewJobPayload {
  const previousClean = withoutCoalescedReviewPayload(previous);
  const incomingClean = withoutCoalescedReviewPayload(incoming);
  const triggerPriority: Record<ReviewTriggerContext["source"], number> = {
    unknown: 0,
    automatic_pull_request: 1,
    github_check_rerun: 2,
    requested_review: 3,
    finding_feedback: 4,
  };
  const previousPriority = triggerPriority[previousClean.trigger?.source ?? "unknown"];
  const incomingPriority = triggerPriority[incomingClean.trigger?.source ?? "unknown"];
  const trigger = previousPriority > incomingPriority
    ? previousClean.trigger
    : incomingClean.trigger;
  const forceFullReview =
    previousClean.forceFullReview === true || incomingClean.forceFullReview === true;
  return {
    ...incomingClean,
    // A normal same-head wake-up must not erase evidence already admitted.
    ...(!incomingClean.reviewFeedback && previousClean.reviewFeedback &&
      previousClean.headSha === incomingClean.headSha &&
      previousClean.githubRepoId === incomingClean.githubRepoId &&
      previousClean.installationId === incomingClean.installationId
      ? { reviewFeedback: previousClean.reviewFeedback }
      : {}),
    ...(trigger ? { trigger } : {}),
    ...(forceFullReview ? { forceFullReview: true } : {}),
  };
}

/**
 * Spend-bearing kinds. Only these carry the per-organization cap, both as the
 * candidate being claimed and as the running work counted against the budget;
 * every other kind is cheap and stays claimable at any depth.
 */
const ORGANIZATION_BUDGETED_JOB_KINDS = ["review", FEEDBACK_REVIEW_JOB_KIND, "respond"] as const;

const PER_ORGANIZATION_CONCURRENCY = readNonNegativeIntEnv(
  "WORKER_PER_ORG_CONCURRENCY",
  2,
);

/** Rows a claim may consider, before the per-organization cap is applied. */
const CLAIM_CANDIDATE_PREDICATE = `status = 'queued'
         AND run_after <= now()
         AND kind = ANY($1::text[])
         AND (
           $2::text IS NULL
           OR (kind = 'webhook-dispatch' AND payload->>'deliveryId' = $2)
         )
         AND (
           NOT $3::boolean
           OR NOT payload ? 'privateWorkerRehearsalNonce'
         )`;

/**
 * Organizations already running the cap's worth of budgeted work.
 *
 * A materialized CTE computes this set once for candidate selection and
 * deferred classification. Both decisions therefore use one statement
 * snapshot without running an aggregate for every queued candidate.
 *
 * `payload->>'sourceOrgId' IS NOT NULL` is load-bearing. A single NULL in the
 * subselect makes `NOT IN` evaluate to NULL for every candidate row, which
 * silently blocks every claim.
 */
const OVER_CAP_ORGANIZATIONS_CTE = `over_cap_organizations(source_org_id) AS MATERIALIZED (
       SELECT payload->>'sourceOrgId'
         FROM jobs
        WHERE $4::int > 0
          AND status = 'running'
          AND kind = ANY($5::text[])
          AND payload->>'sourceOrgId' IS NOT NULL
        GROUP BY 1
       HAVING count(*) >= $4::int
     )`;

/**
 * Result of one claim attempt.
 *
 * `deferred` separates "nothing is ready" from "ready work exists, and only the
 * per-organization cap held it back". The two need different poll behavior: a
 * deferred claim becomes claimable the moment a running job of that
 * organization finishes, so a caller that backs off on an empty queue must not
 * back off on this.
 */
export type ClaimOutcome =
  | { status: "claimed"; job: ClaimedJob }
  | { status: "empty" }
  | { status: "deferred" };

export interface ClaimJobOptions {
  exactWebhookDispatchDeliveryId?: string;
  excludePrivateWorkerRehearsals?: boolean;
  /** Per-organization running-job cap; 0 disables it. Defaults to WORKER_PER_ORG_CONCURRENCY. */
  perOrganizationConcurrency?: number;
}

/**
 * Claim one job, reporting whether an empty result was an empty queue or work
 * deferred by the per-organization cap.
 */
export async function claimNextJob(
  pool: Pool,
  workerId: string,
  allowedKinds: readonly string[],
  options: ClaimJobOptions = {},
): Promise<ClaimOutcome> {
  const capabilities = [...new Set(allowedKinds.filter(Boolean))];
  if (capabilities.length === 0) {
    throw new Error("claimJob requires at least one allowed job kind");
  }
  const perOrganizationConcurrency =
    options.perOrganizationConcurrency ?? PER_ORGANIZATION_CONCURRENCY;
  const parameters = [
    capabilities,
    options.exactWebhookDispatchDeliveryId ?? null,
    options.excludePrivateWorkerRehearsals === true,
    perOrganizationConcurrency,
    [...ORGANIZATION_BUDGETED_JOB_KINDS],
  ];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const selected = await client.query<{
      id: string | null;
      kind: string | null;
      payload: Record<string, unknown> | null;
      attempts: number | null;
      max_attempts: number | null;
      created_at: Date | null;
      deferred: boolean;
    }>(
      `WITH ${OVER_CAP_ORGANIZATIONS_CTE},
       claimable AS MATERIALIZED (
         SELECT id, kind, payload, attempts, max_attempts, created_at
           FROM jobs candidate
          WHERE ${CLAIM_CANDIDATE_PREDICATE}
            AND (
              $4::int <= 0
              OR NOT (kind = ANY($5::text[]))
              OR candidate.payload->>'sourceOrgId' IS NULL
              OR candidate.payload->>'sourceOrgId' NOT IN (
                SELECT source_org_id FROM over_cap_organizations
              )
            )
          ORDER BY CASE WHEN kind = 'github-reaction' THEN 0 ELSE 1 END, id
          FOR UPDATE SKIP LOCKED
          LIMIT 1
       )
       SELECT claimable.id, claimable.kind, claimable.payload,
              claimable.attempts, claimable.max_attempts, claimable.created_at,
              CASE
                WHEN claimable.id IS NOT NULL OR $4::int <= 0 THEN false
                ELSE EXISTS (
                  SELECT 1
                    FROM jobs candidate
                   WHERE ${CLAIM_CANDIDATE_PREDICATE}
                     AND kind = ANY($5::text[])
                     AND candidate.payload->>'sourceOrgId' IN (
                       SELECT source_org_id FROM over_cap_organizations
                     )
                )
              END AS deferred
         FROM (VALUES (1)) AS result(seed)
         LEFT JOIN claimable ON true`,
      parameters,
    );
    const row = selected.rows[0];
    if (!row) throw new Error("claim classification returned no row");
    if (row.id === null) {
      await client.query("COMMIT");
      return row.deferred ? { status: "deferred" } : { status: "empty" };
    }
    if (
      row.kind === null ||
      row.payload === null ||
      row.attempts === null ||
      row.max_attempts === null ||
      row.created_at === null
    ) {
      throw new Error("claimed job returned incomplete candidate data");
    }
    const receipts = (row.kind === "review" || row.kind === FEEDBACK_REVIEW_JOB_KIND) && (await client.query(
      "SELECT to_regclass('job_attempt_receipts') IS NOT NULL AS available",
    )).rows[0]?.available === true;
    if (receipts) {
      await client.query("UPDATE jobs SET active_claim_receipt_id = NULL WHERE id = $1", [row.id]);
    }
    const claimed = await client.query<{ locked_at: Date }>(
      `UPDATE jobs
       SET status = 'running', attempts = attempts + 1,
           locked_at = date_trunc('milliseconds', clock_timestamp()), locked_by = $2
       WHERE id = $1
       RETURNING locked_at`,
      [row.id, workerId],
    );
    const lockedAt = claimed.rows[0]?.locked_at;
    if (!lockedAt) throw new Error("claimed job returned no lock timestamp");
    let receiptClaim: ReceiptClaim | undefined;
    if (receipts) {
      const [receiptId] = await appendPreparedReceiptBatch(client,
        [claimEvent(row.id, row.attempts + 1, null, "claim", "started", null, null, row.kind)]);
      await client.query("UPDATE jobs SET active_claim_receipt_id = $2::bigint WHERE id = $1::bigint", [row.id, receiptId]);
      receiptClaim = Object.freeze({ jobId: row.id, receiptId: receiptId! });
    }
    await client.query("COMMIT");
    return {
      status: "claimed",
      job: {
        id: Number(row.id),
        kind: row.kind,
        payload: row.payload,
        attempts: row.attempts + 1,
        maxAttempts: row.max_attempts,
        createdAt: row.created_at,
        lockedAt,
        lockedBy: workerId,
        ...(receiptClaim ? { receiptClaim } : {}),
      },
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

type TransitionJob = Pick<ClaimedJob, "lockedBy"> &
  Partial<Pick<ClaimedJob, "receiptClaim" | "lockedAt">> & { id: number | string };

/**
 * Claim one job, collapsing "empty queue" and "deferred by the cap" into null.
 *
 * Callers that only drain what is claimable right now (the bounded web drain,
 * the exact webhook dispatch) treat both the same way. A polling loop wants
 * `claimNextJob` instead: backing off on a deferred claim leaves a ready
 * backlog waiting for the idle ceiling after slots free.
 */
export async function claimJob(
  pool: Pool,
  workerId: string,
  allowedKinds: readonly string[],
  options: ClaimJobOptions = {},
): Promise<ClaimedJob | null> {
  const outcome = await claimNextJob(pool, workerId, allowedKinds, options);
  return outcome.status === "claimed" ? outcome.job : null;
}

/** Managed workers already wake for heartbeats. Bound their idle delay before jitter. */
export function workerIdlePollMaxMs(
  pollIntervalMs: number,
  configuredMaxMs: number,
  managed: boolean,
  heartbeatMs: number | null,
): number {
  const ceiling = managed && heartbeatMs !== null
    ? Math.min(configuredMaxMs, heartbeatMs)
    : configuredMaxMs;
  return Math.max(pollIntervalMs, ceiling);
}

/**
 * Poll delay for a claim loop that received no job.
 *
 * A deferred claim means ready work exists and only the per-organization cap
 * held it back, so the loop yields its slot for one base interval and leaves
 * the idle delay untouched: growing it would leave a full backlog idle until
 * the idle ceiling elapses after slots free. Only an empty queue and a claim
 * error back off toward that ceiling.
 */
export function nextClaimPollDelay(
  outcome: "empty" | "deferred" | "error",
  current: {
    idleDelayMs: number;
    pollIntervalMs: number;
    idlePollMaxMs: number;
  },
): { sleepMs: number; idleDelayMs: number } {
  if (outcome === "deferred") {
    return { sleepMs: current.pollIntervalMs, idleDelayMs: current.idleDelayMs };
  }
  const grown = Math.min(current.idleDelayMs * 2, current.idlePollMaxMs);
  return {
    sleepMs: outcome === "error" ? grown : current.idleDelayMs,
    idleDelayMs: grown,
  };
}

/**
 * Mark a job done. Scoped by `status = 'running' AND locked_by = $lockedBy` so
 * a worker finishing late cannot stamp `done` over a job the watchdog already
 * requeued and a second worker re-claimed under a new lock (which would mask a
 * concurrent double-run). Only the current lock holder can complete the row.
 * A coalesced feedback payload was admitted when it was attached to the
 * running job. Completion carries it forward even if admission is disabled.
 */
export async function completeJob(
  pool: Pool,
  job: TransitionJob,
): Promise<"done" | "coalesced" | "lost"> {
  return withFeedbackControl(pool, async (client) => {
  // Serialize promotion with enqueue under the PR and legacy name locks.
  // Older writers also take the stable lock before transitioning this row.
  const candidate = await client.query<{ payload: StoredReviewJobPayload }>(
    `SELECT payload FROM jobs
      WHERE id = $1 AND status = 'running' AND locked_by = $2
        AND kind IN ('review', 'review-feedback')
        AND jsonb_typeof(payload -> $3) = 'object'`,
    [job.id, job.lockedBy, COALESCED_REVIEW_PAYLOAD_KEY],
  );
  const payload = candidate.rows[0]?.payload;
  if (payload) {
    const repositoryId = Number.isSafeInteger(payload.githubRepoId) && payload.githubRepoId > 0
      ? payload.githubRepoId
      : (await client.query<{ github_repo_id: string }>(
          "SELECT github_repo_id FROM repositories WHERE full_name = $1 LIMIT 1",
          [payload.repoFullName],
        )).rows[0]?.github_repo_id;
    if (repositoryId) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `postil:review-pr:${[String(repositoryId), String(payload.prNumber)].join("\u001f")}`,
      ]);
    }
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `postil:active-review:${[payload.repoFullName, String(payload.prNumber), payload.headSha].join("\u001f")}`,
    ]);
    if (repositoryId) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `postil:active-review:${[String(repositoryId), String(payload.prNumber), payload.headSha].join("\u001f")}`,
      ]);
    }
  }
  if (job.receiptClaim) return transitionReceiptClaim(client as unknown as Pool, job as ReviewClaimLease,
    (locked) => completeJob(locked as unknown as Pool, { ...job, receiptClaim: undefined, id: job.receiptClaim!.jobId }),
    (result) => result === "coalesced" ? "coalesced" : "succeeded");
  const result = await client.query<{ outcome: "done" | "coalesced" | "lost" }>(
    `WITH transitioned AS (
       UPDATE jobs
          SET status = 'done', locked_at = NULL, locked_by = NULL,
              last_error = NULL
        WHERE id = $1 AND status = 'running' AND locked_by = $2
      RETURNING kind, payload -> $3 AS pending, max_attempts
     ), inserted AS (
       INSERT INTO jobs (kind, payload, status, run_after, max_attempts)
       SELECT CASE WHEN pending ? 'reviewFeedback' THEN 'review-feedback' ELSE 'review' END, pending, 'queued', now(), max_attempts
         FROM transitioned
        WHERE kind IN ('review', 'review-feedback') AND jsonb_typeof(pending) = 'object'
       RETURNING id
     )
     SELECT CASE
       WHEN EXISTS (SELECT 1 FROM inserted) THEN 'coalesced'
       WHEN EXISTS (SELECT 1 FROM transitioned) THEN 'done'
       ELSE 'lost'
     END AS outcome`,
    [job.id, job.lockedBy, COALESCED_REVIEW_PAYLOAD_KEY],
  );
  return result.rows[0]?.outcome ?? "lost";
  });
}

export async function continueClaimedJob(
  pool: Pool,
  job: TransitionJob,
  payload: Record<string, unknown>,
  options: { runAfter?: Date } = {},
): Promise<void> {
  if (job.receiptClaim) {
    const result = await transitionReceiptClaim(pool, job as ReviewClaimLease, async (client) => {
      await continueClaimedJob(client as unknown as Pool, { ...job, receiptClaim: undefined, id: job.receiptClaim!.jobId }, payload, options);
      return "continued";
    }, () => "continued");
    if (result === "lost") throw new Error("job continuation lost its lease");
    return;
  }
  const result = await pool.query(
    `UPDATE jobs
        SET payload = $3, status = 'queued', attempts = 0,
            run_after = COALESCE($4, now()), locked_at = NULL,
            locked_by = NULL, last_error = NULL
      WHERE id = $1 AND status = 'running' AND locked_by = $2`,
    [job.id, job.lockedBy, JSON.stringify(payload), options.runAfter ?? null],
  );
  if ((result.rowCount ?? 0) !== 1) {
    throw new Error("job continuation lost its lease");
  }
}

/** Requeue claims owned by one stopping worker without consuming an attempt. */
export async function requeueJobsOwnedBy(
  pool: Pool,
  lockedByPrefix: string,
  reason: string,
  kinds: readonly string[],
  jobIds: readonly (number | string)[],
  expectedClaims?: readonly ReviewClaimLease[],
): Promise<number> {
  if (expectedClaims) {
    let count = 0;
    for (const lease of expectedClaims) {
      if (!jobIds.includes(lease.id) || !lease.lockedBy.startsWith(lockedByPrefix)) continue;
      if (!lease.receiptClaim) {
        count += await requeueJobsOwnedBy(pool, lockedByPrefix, reason, kinds, [lease.id]);
        continue;
      }
      const result = await withFeedbackControl(pool, (client) => transitionReceiptClaim(client as unknown as Pool, lease, async (client) => {
        if (!await requeueJobsOwnedBy(client as unknown as Pool, lockedByPrefix, reason, kinds,
          [lease.receiptClaim!.jobId])) return "lost";
        const row = (await client.query("SELECT status FROM jobs WHERE id = $1::bigint",
          [lease.receiptClaim!.jobId])).rows[0];
        return row?.status === "done" ? "coalesced" : "requeued";
      }, (result) => result === "coalesced" ? "coalesced" : "interrupted"));
      if (result !== "lost") count += 1;
    }
    return count;
  }
  if (!lockedByPrefix) throw new Error("requeueJobsOwnedBy requires a lock-owner prefix");
  const allowedKinds = [...new Set(kinds.filter(Boolean))];
  if (allowedKinds.length === 0) {
    throw new Error("requeueJobsOwnedBy requires at least one safe job kind");
  }
  const ownedJobIds = [...new Set(jobIds.filter((id) => typeof id === "string" ? /^[1-9][0-9]*$/.test(id) : Number.isSafeInteger(id) && id > 0))];
  if (ownedJobIds.length === 0) return 0;
  const redactedReason = redactAndTruncate(reason, 2000);
  return withFeedbackControl(pool, async (client, enabled) => {
  const result = await client.query<{ count: string }>(
    `WITH transitioned AS (
       UPDATE jobs
          SET status = CASE
                WHEN kind IN ('review', 'review-feedback') AND NOT payload ? 'recoveryReviewId'
                     AND jsonb_typeof(payload -> $5) = 'object'
                     AND (NOT ((payload -> $5) ? 'reviewFeedback') OR $6::boolean)
                  THEN 'done'::job_status
                ELSE 'queued'::job_status
              END,
              attempts = CASE
                WHEN kind IN ('review', 'review-feedback') AND NOT payload ? 'recoveryReviewId'
                     AND jsonb_typeof(payload -> $5) = 'object'
                     AND (NOT ((payload -> $5) ? 'reviewFeedback') OR $6::boolean)
                  THEN attempts
                ELSE GREATEST(attempts - 1, 0)
              END,
              locked_at = NULL, locked_by = NULL,
              last_error = $2,
              run_after = now()
        WHERE status = 'running'
          AND left(locked_by, length($1)) = $1
          AND kind = ANY($3::text[])
          AND id = ANY($4::bigint[])
      RETURNING kind, payload -> $5 AS pending, max_attempts, payload ? 'recoveryReviewId' AS recovering
     ), inserted AS (
       INSERT INTO jobs (kind, payload, status, run_after, max_attempts)
       SELECT CASE WHEN pending ? 'reviewFeedback' THEN 'review-feedback' ELSE 'review' END, pending, 'queued', now(), max_attempts
         FROM transitioned
        WHERE kind IN ('review', 'review-feedback') AND NOT recovering AND jsonb_typeof(pending) = 'object'
          AND (NOT pending ? 'reviewFeedback' OR $6::boolean)
       RETURNING id
     )
     SELECT count(*)::text AS count FROM transitioned`,
    [
      lockedByPrefix,
      redactedReason,
      allowedKinds,
      ownedJobIds,
      COALESCED_REVIEW_PAYLOAD_KEY,
      enabled,
    ],
  );
  return Number(result.rows[0]?.count ?? 0);
  });
}

export function backoffMs(attempts: number): number {
  return Math.min(30_000 * 2 ** Math.max(attempts - 1, 0), 15 * 60_000);
}

/**
 * Mark a job failed; requeue with backoff while attempts remain.
 *
 * Returns "coalesced" when a pending review intent replaces this attempt,
 * "retried" for an ordinary retry, "failed" for the permanent transition,
 * or "lost" when another path already owns the row. Both retry and final
 * transitions are conditioned on `status = 'running'`, so a late caller
 * cannot resurrect or re-fail work owned by another worker.
 *
 * Pass `opts.permanent` for a deterministic, non-retryable error (e.g. a
 * broken CA store or a missing CLI binary). Without retained review intent,
 * the job goes straight to `failed` because retrying the same work against the
 * same image would fail identically. Retained intent becomes a fresh queued
 * job, preserving the immutable publication identity of the failed attempt.
 * Staged publication recovery retains that intent until completion, including
 * when recovery itself reaches a terminal failure.
 */
export async function failJob(
  pool: Pool,
  job: TransitionJob & Pick<ClaimedJob, "attempts" | "maxAttempts">,
  error: string,
  opts: {
    permanent?: boolean;
    retryAt?: Date;
    /** Refund this attempt while waiting for a future `retryAt`. */
    preserveAttempts?: boolean;
    failureFollowup?: {
      kind: "respond-failure-comment";
      payload: Record<string, unknown>;
      maxAttempts: number;
    };
  } = {},
): Promise<"retried" | "failed" | "coalesced" | "lost"> {
  if (job.receiptClaim) return withFeedbackControl(pool, (client) => transitionReceiptClaim(client as unknown as Pool, job as ReviewClaimLease,
    (client) => failJobWithoutReceipt(client as unknown as Pool, { ...job, receiptClaim: undefined, id: job.receiptClaim!.jobId }, error, opts),
    (result) => result === "retried" ? "retry" : result === "coalesced" ? "coalesced" : "failed"));
  return failJobWithoutReceipt(pool, job, error, opts);
}

async function failJobWithoutReceipt(
  pool: Pool, job: Parameters<typeof failJob>[1], error: string,
  opts: NonNullable<Parameters<typeof failJob>[3]>,
): ReturnType<typeof failJob> {
  const redactedError = redactAndTruncate(error, 2000);
  const retryAt = opts.retryAt && Number.isFinite(opts.retryAt.getTime()) ? new Date(opts.retryAt) : null;
  if (retryAt && retryAt.getTime() > Date.now()) {
    // Spread jobs sharing an upstream reset without ever moving them before it.
    const spreadMs = (Math.imul(Number(job.id), 0x9e3779b1) >>> 0) % 1001;
    retryAt.setTime(Math.min(8_640_000_000_000_000, retryAt.getTime() + spreadMs));
  }
  // A wait for an upstream reset is not a handled attempt.
  const preserveAttempt = opts.preserveAttempts === true && retryAt !== null && retryAt.getTime() > Date.now();
  const delay = backoffMs(job.attempts);
  return withFeedbackControl(pool, async (client, enabled) => {
  if (!opts.permanent && job.attempts < job.maxAttempts) {
    // Guarded by `status = 'running'` (mirroring the final-fail path below).
    // If the watchdog already requeued this stalled job and a second worker
    // re-claimed it (`status` now 'queued' or 'running' under a new owner with
    // a higher attempt count), a late transient-retry from the original worker
    // must NOT reset it back to 'queued': that would resurrect a job another
    // worker owns and let a third worker run it concurrently (double review /
    // reply / check-runs / LLM spend). rowCount 0 means we lost the row; report
    // "lost" and do not resurrect it.
    const res = await client.query<{ outcome: "coalesced" | "retried" | "failed" | "lost" }>(
      `WITH transitioned AS (
         UPDATE jobs
            SET attempts = CASE WHEN $8::boolean THEN GREATEST(attempts - 1, 0) ELSE attempts END,
                status = CASE
                  WHEN kind IN ('review', 'review-feedback') AND NOT payload ? 'recoveryReviewId'
                       AND jsonb_typeof(payload -> $5) = 'object'
                       AND (NOT ((payload -> $5) ? 'reviewFeedback') OR $6::boolean)
                    THEN 'failed'::job_status
                  ELSE 'queued'::job_status
                END,
                locked_at = NULL, locked_by = NULL,
                last_error = $2,
                run_after = CASE
                  WHEN kind IN ('review', 'review-feedback') AND NOT payload ? 'recoveryReviewId'
                       AND jsonb_typeof(payload -> $5) = 'object'
                       AND (NOT ((payload -> $5) ? 'reviewFeedback') OR $6::boolean)
                    THEN now()
                  ELSE GREATEST(now() + ($3 || ' milliseconds')::interval, $7::timestamptz)
                END
          WHERE id = $1 AND status = 'running' AND locked_by = $4
        RETURNING status, kind, payload -> $5 AS pending, payload ->> 'installationId' AS installation_id, max_attempts, payload ? 'recoveryReviewId' AS recovering
       ), inserted AS (
         INSERT INTO jobs (kind, payload, status, run_after, max_attempts)
         SELECT CASE WHEN pending ? 'reviewFeedback' THEN 'review-feedback' ELSE 'review' END, pending, 'queued',
           CASE WHEN $7::timestamptz IS NOT NULL AND pending ->> 'installationId' = installation_id
             THEN GREATEST(now() + ($3 || ' milliseconds')::interval, $7::timestamptz)
             ELSE now() END, max_attempts
           FROM transitioned
          WHERE kind IN ('review', 'review-feedback') AND NOT recovering AND jsonb_typeof(pending) = 'object'
            AND (NOT pending ? 'reviewFeedback' OR $6::boolean)
         RETURNING id
       )
       SELECT CASE
         WHEN EXISTS (SELECT 1 FROM inserted) THEN 'coalesced'
         WHEN EXISTS (SELECT 1 FROM transitioned WHERE status = 'queued') THEN 'retried'
         WHEN EXISTS (SELECT 1 FROM transitioned WHERE status = 'failed') THEN 'failed'
         ELSE 'lost'
       END AS outcome`,
      [job.id, redactedError, String(delay), job.lockedBy, COALESCED_REVIEW_PAYLOAD_KEY, enabled, retryAt, preserveAttempt],
    );
    return res.rows[0]?.outcome ?? "lost";
  }
  // Conditional transition (reached on exhausted attempts or a permanent
  // error): only the caller that flips `running` -> `failed` gets rowCount 1.
  // If the watchdog already failed this job (worker died mid-run), this
  // affects 0 rows. The winner is the single owner of any follow-up side
  // effect (e.g. posting a user-facing failure comment).
  const res = opts.failureFollowup
    ? await client.query<{ outcome: "coalesced" | "failed" | "lost" }>(
        `WITH transitioned AS (
           UPDATE jobs
              SET status = 'failed',
                  locked_at = NULL, locked_by = NULL,
                  last_error = $2, run_after = now()
            WHERE id = $1 AND status = 'running' AND locked_by = $3
          RETURNING status, kind, payload -> $4 AS pending, payload ->> 'installationId' AS installation_id, max_attempts, payload ? 'recoveryReviewId' AS recovering
         ), inserted_review AS (
           INSERT INTO jobs (kind, payload, status, run_after, max_attempts)
           SELECT CASE WHEN pending ? 'reviewFeedback' THEN 'review-feedback' ELSE 'review' END, pending, 'queued',
             CASE WHEN $9::timestamptz IS NOT NULL AND pending ->> 'installationId' = installation_id
               THEN GREATEST(now() + ($10 || ' milliseconds')::interval, $9::timestamptz)
               ELSE now() END, max_attempts
             FROM transitioned
            WHERE kind IN ('review', 'review-feedback') AND NOT recovering AND jsonb_typeof(pending) = 'object'
              AND (NOT pending ? 'reviewFeedback' OR $8::boolean)
           RETURNING id
         ), inserted_followup AS (
         INSERT INTO jobs (kind, payload, max_attempts)
         SELECT $5, $6::jsonb, $7
           FROM transitioned
          WHERE status = 'failed' AND NOT recovering
            AND NOT (kind IN ('review', 'review-feedback') AND jsonb_typeof(pending) = 'object'
                     AND (NOT pending ? 'reviewFeedback' OR $8::boolean))
         RETURNING id
         )
         SELECT CASE
           WHEN EXISTS (SELECT 1 FROM inserted_review) THEN 'coalesced'
           WHEN EXISTS (SELECT 1 FROM transitioned WHERE status = 'failed') THEN 'failed'
           ELSE 'lost'
         END AS outcome`,
        [
          job.id,
          redactedError,
          job.lockedBy,
          COALESCED_REVIEW_PAYLOAD_KEY,
          opts.failureFollowup.kind,
          JSON.stringify(opts.failureFollowup.payload),
          opts.failureFollowup.maxAttempts,
          enabled,
          retryAt,
          String(delay),
        ],
      )
    : await client.query<{ outcome: "coalesced" | "failed" | "lost" }>(
        `WITH transitioned AS (
           UPDATE jobs
              SET status = 'failed',
                  locked_at = NULL, locked_by = NULL,
                  last_error = $2, run_after = now()
            WHERE id = $1 AND status = 'running' AND locked_by = $3
          RETURNING status, kind, payload -> $4 AS pending, payload ->> 'installationId' AS installation_id, max_attempts, payload ? 'recoveryReviewId' AS recovering
         ), inserted AS (
           INSERT INTO jobs (kind, payload, status, run_after, max_attempts)
           SELECT CASE WHEN pending ? 'reviewFeedback' THEN 'review-feedback' ELSE 'review' END, pending, 'queued',
             CASE WHEN $6::timestamptz IS NOT NULL AND pending ->> 'installationId' = installation_id
               THEN GREATEST(now() + ($7 || ' milliseconds')::interval, $6::timestamptz)
               ELSE now() END, max_attempts
             FROM transitioned
            WHERE kind IN ('review', 'review-feedback') AND NOT recovering AND jsonb_typeof(pending) = 'object'
              AND (NOT pending ? 'reviewFeedback' OR $5::boolean)
           RETURNING id
         )
         SELECT CASE
           WHEN EXISTS (SELECT 1 FROM inserted) THEN 'coalesced'
           WHEN EXISTS (SELECT 1 FROM transitioned WHERE status = 'failed') THEN 'failed'
           ELSE 'lost'
         END AS outcome`,
        [job.id, redactedError, job.lockedBy, COALESCED_REVIEW_PAYLOAD_KEY, enabled, retryAt, String(delay)],
      );
  return (res.rows[0] as { outcome?: "coalesced" | "failed" | "lost" } | undefined)
    ?.outcome ?? "lost";
  });
}

/**
 * Wall-clock ceiling on indefinite reconciliation (a job that ignores
 * `max_attempts` because it is waiting out a forge outage rather than
 * retrying its own work). Indefinite retry exists to survive that outage,
 * not to retry forever, so it is bounded by elapsed time since the job was
 * first created rather than by attempt count.
 */
export const PUBLICATION_RECONCILIATION_BUDGET_MS = readPositiveIntEnv(
  "POSTIL_PUBLICATION_RECONCILIATION_BUDGET_MS",
  60 * 60 * 1000,
);

/**
 * Requeue reconciliation work until its target state is superseded or
 * published, or until `budgetMs` has elapsed since the job was created. Past
 * the budget the job fails permanently instead of requeuing. Review
 * publication recovery supplies the durable review-finish time so queue age
 * cannot consume the lifecycle budget before reconciliation starts.
 */
export async function retryJobIndefinitely(
  pool: Pool,
  job: TransitionJob & Pick<ClaimedJob, "attempts" | "createdAt">,
  error: string,
  budget:
    | number
    | { budgetMs?: number; startedAt?: Date } = PUBLICATION_RECONCILIATION_BUDGET_MS,
): Promise<"retried" | "lost" | "exhausted"> {
  if (job.receiptClaim) return transitionReceiptClaim(pool, job as ReviewClaimLease,
    (client) => retryJobIndefinitely(client as unknown as Pool, { ...job, receiptClaim: undefined, id: job.receiptClaim!.jobId }, error, budget),
    (result) => result === "exhausted" ? "failed" : "retry");
  const redactedError = redactAndTruncate(error, 2000);
  const budgetMs = typeof budget === "number"
    ? budget
    : (budget.budgetMs ?? PUBLICATION_RECONCILIATION_BUDGET_MS);
  const startedAt = typeof budget === "number"
    ? job.createdAt
    : (budget.startedAt ?? job.createdAt);
  const elapsedMs = Math.max(0, Date.now() - startedAt.getTime());
  if (elapsedMs > budgetMs) {
    const budgetMessage = redactAndTruncate(
      `${error} (reconciliation budget of ${Math.round(budgetMs / 60_000)} minute(s) exhausted after ${Math.round(elapsedMs / 60_000)} minute(s); failing permanently)`,
      2000,
    );
    const res = await pool.query(
      `UPDATE jobs
       SET status = 'failed', locked_at = NULL, locked_by = NULL,
           last_error = $2, run_after = now()
       WHERE id = $1 AND status = 'running' AND locked_by = $3`,
      [job.id, budgetMessage, job.lockedBy],
    );
    return (res.rowCount ?? 0) > 0 ? "exhausted" : "lost";
  }
  const delay = backoffMs(job.attempts);
  const res = await pool.query(
    `UPDATE jobs
     SET status = 'queued', locked_at = NULL, locked_by = NULL,
         last_error = $2, run_after = now() + ($3 || ' milliseconds')::interval
     WHERE id = $1 AND status = 'running' AND locked_by = $4`,
    [job.id, redactedError, String(delay), job.lockedBy],
  );
  return (res.rowCount ?? 0) > 0 ? "retried" : "lost";
}

export async function queueDepth(pool: Pool): Promise<number> {
  const res = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM jobs WHERE status = 'queued'`,
  );
  return Number(res.rows[0]?.count ?? 0);
}
