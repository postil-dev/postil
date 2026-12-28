import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";

import { createCheckRun, findCheckRunByExternalId, GitHubHttpError } from "@/lib/github/checks";
import { readGitHubReviewFeedback } from "@/lib/github/publication-threads";

import type { Pool } from "pg";
import { createEphemeralDatabase } from "./ephemeral-database";

import type { ClaimedJob } from "@/lib/queue";
import { WorkerInterruptionRehearsalError } from "@/lib/private-worker-rehearsal";
import "./quiet-console";

const OLD_ENV = { ...process.env };
// Capture real SQL transitions before replacing the queue boundary for runner tests.
const sqlQueue = { ...await import("@/lib/queue") };
let sqlFailurePool: Pool | undefined;

const jobs: ClaimedJob[] = [];
const completed: number[] = [];
const failed: Array<{ id: number; error: string }> = [];
const finiteRetrySchedules: Array<{
  id: number;
  attempts: number;
  maxAttempts: number;
  delayMs: number;
}> = [];
const failureFollowups: Array<Record<string, unknown>> = [];
const permanentFailures: number[] = [];
const failureDeadlines: Array<Date | undefined> = [];
const attemptPreservations: Array<boolean | undefined> = [];
const retriedIndefinitely: Array<{
  id: number;
  error: string;
  startedAt?: Date;
}> = [];
const shutdownRequeues: number[] = [];
let claimCalls = 0;
const claimCapabilities: string[][] = [];
const claimOptions: Array<Record<string, unknown> | undefined> = [];
let reviewRun: (() => Promise<void>) | undefined;
let respondRun: (() => Promise<void>) | undefined;
let respondDeliveryRun: (() => Promise<void>) | undefined;
let respondFailureCommentRun: (() => Promise<void>) | undefined;
let webhookCommentRun: (() => Promise<void>) | undefined;
let githubReactionRun: (() => Promise<void>) | undefined;
let hostedProviderKeyLifecycleRun: (() => Promise<void>) | undefined;
let billingContactVerificationRun: (() => Promise<void>) | undefined;
let billingSettlementRun: (() => Promise<void>) | undefined;
let operatorAlertRun: (() => Promise<void>) | undefined;
let customerNotificationEmailRun: (() => Promise<void>) | undefined;
const customerNotificationEmailFailures: Array<{
  payload: Record<string, unknown>;
  terminal: boolean;
}> = [];
let gateStateSyncRun: (() => Promise<void>) | undefined;
let publicationLifecycleActivated = true;
let gateJobLeaseActive = true;
let cleanupRun: (() => Promise<void>) | undefined;
let findingFeedbackRun: (() => Promise<void>) | undefined;
let reviewFeedbackRun: (() => Promise<void>) | undefined;
let webhookDeliveryLoadError: Error | undefined;
let webhookDeliveryToLoad:
  | { deliveryId: string; event: string; action: string | null; payload: unknown }
  | undefined;
let webhookDispatchError: Error | undefined;
let webhookDispatchOptions: Record<string, unknown> | undefined;
const webhookDeliveriesCompleted: string[] = [];
let reviewTiming:
  | { queuedAt: Date; startedAt: Date; lease?: ClaimedJob }
  | undefined;
let reviewProcessGroup: string | undefined;
let reviewSignal: AbortSignal | undefined;
let reviewPublicationStartedCallback: (() => void) | undefined;
const operationalFailures: string[] = [];
const operationalWarnings: string[] = [];

class MockWorkerShutdownError extends Error {}
class MockReviewPublicationReconciliationError extends Error {
  readonly reconciliationStartedAt = new Date("2026-08-27T18:30:00.000Z");
}
class MockBoundedJobRetryError extends Error {}
class MockPermanentJobError extends Error {
  permanent = true;
}
class MockWebhookDeliveryStateError extends Error {}
class MockGitHubHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GitHubHttpError";
  }
}

class MockHostedInferenceReleaseDarkError extends Error {
  constructor(readonly releaseSha: string) {
    super("managed hosted inference release is awaiting activation");
  }
}
class MockPublicationLifecycleReleaseDarkError extends Error {
  constructor() {
    super("publication lifecycle release is awaiting activation");
  }
}

mock.module("@/lib/server-observability", () => ({
  reportOperationalFailure: (_processGroup: string, failureClass: string) => {
    operationalFailures.push(failureClass);
  },
  reportOperationalWarning: (_processGroup: string, warning: string) => {
    operationalWarnings.push(warning);
  },
}));

mock.module("@/lib/db", () => ({
  getDb: () => ({}),
  getPool: () => ({ query: async () => ({ rows: [], rowCount: 0 }) }),
  getDiagnosticPool: () => ({ query: async () => ({ rows: [], rowCount: 0 }) }),
  schema: {},
}));

mock.module("@/lib/release-job-rollout", () => ({
  HostedInferenceReleaseDarkError: MockHostedInferenceReleaseDarkError,
  PublicationLifecycleReleaseDarkError:
    MockPublicationLifecycleReleaseDarkError,
  deferHostedProviderKeyLifecycleForRelease: async () => "deferred",
  deferHostedReviewForRelease: async () => "deferred",
  withPublicationLifecycleReleaseActive: async <T>(
    _pool: unknown,
    operation: (db: unknown, client: unknown) => Promise<T>,
  ) => {
    if (!publicationLifecycleActivated) {
      throw new MockPublicationLifecycleReleaseDarkError();
    }
    return operation({}, {});
  },
}));

mock.module("@/lib/operator-alerts", () => ({
  ensureOperatorAlertDelivery: async () => undefined,
  normalizeLegacyOperatorAlertPayload: (payload: Record<string, unknown>) =>
    typeof payload.eventKey === "string" ? payload : null,
  recordOperatorAlertDelivered: async () => undefined,
  recordOperatorAlertFailure: async () => undefined,
}));

mock.module("@/lib/paddle-billing", () => ({
  runBillingSettlement: async () => {
    await billingSettlementRun?.();
  },
}));

mock.module("@/lib/customer-notification-email", () => ({
  runCustomerNotificationEmailJob: async () => {
    await customerNotificationEmailRun?.();
  },
  recordCustomerNotificationEmailFailure: async (
    _db: unknown,
    payload: Record<string, unknown>,
    _error: string,
    terminal: boolean,
  ) => {
    customerNotificationEmailFailures.push({ payload, terminal });
  },
}));

mock.module("@/lib/queue", () => ({
  FEEDBACK_REVIEW_JOB_KIND: "review-feedback",
  HOSTED_PROVIDER_KEY_LIFECYCLE_JOB_KIND: "hosted-provider-key-lifecycle",
  WebhookDeliveryStateError: MockWebhookDeliveryStateError,
  isBoundedJobRetryError: (error: unknown) =>
    error instanceof MockBoundedJobRetryError,
  isPermanentJobError: (error: unknown) =>
    error instanceof MockPermanentJobError,
  claimJob: async (
    _pool: unknown,
    _workerId: string,
    allowedKinds: readonly string[],
    options?: Record<string, unknown>,
  ) => {
    claimCalls += 1;
    claimCapabilities.push([...allowedKinds]);
    claimOptions.push(options);
    return jobs.shift();
  },
  completeJob: async (_pool: unknown, job: ClaimedJob) => {
    completed.push(job.id);
  },
  externalSideEffectLeaseActive: async () => gateJobLeaseActive,
  continueClaimedJob: async () => undefined,
  completeWebhookDelivery: async (_pool: unknown, deliveryId: string) => {
    webhookDeliveriesCompleted.push(deliveryId);
  },
  loadWebhookDelivery: async () => {
    if (webhookDeliveryLoadError) throw webhookDeliveryLoadError;
    return webhookDeliveryToLoad ?? null;
  },
  failJob: async (
    _pool: unknown,
    job: ClaimedJob,
    error: string,
    options?: {
      permanent?: boolean;
      retryAt?: Date;
      preserveAttempts?: boolean;
      failureFollowup?: { kind: "respond-failure-comment"; payload: Record<string, unknown>; maxAttempts: number };
    },
  ) => {
    failed.push({ id: job.id, error });
    failureDeadlines.push(options?.retryAt);
    attemptPreservations.push(options?.preserveAttempts);
    if (sqlFailurePool) return sqlQueue.failJob(sqlFailurePool, job, error, options);
    if (options?.permanent) permanentFailures.push(job.id);
    if (options?.failureFollowup) {
      failureFollowups.push(options.failureFollowup.payload);
    }
    if (
      job.kind === "webhook-dispatch" &&
      webhookDispatchError instanceof MockBoundedJobRetryError &&
      !options?.permanent &&
      job.attempts < job.maxAttempts
    ) {
      finiteRetrySchedules.push({
        id: job.id,
        attempts: job.attempts,
        maxAttempts: job.maxAttempts,
        delayMs: Math.min(
          30_000 * 2 ** Math.max(job.attempts - 1, 0),
          15 * 60_000,
        ),
      });
      return "retried";
    }
    return "failed";
  },
  retryJobIndefinitely: async (
    _pool: unknown,
    job: ClaimedJob,
    error: string,
    budget?: number | { startedAt?: Date },
  ) => {
    retriedIndefinitely.push({
      id: job.id,
      error,
      ...(typeof budget === "object" && budget.startedAt
        ? { startedAt: budget.startedAt }
        : {}),
    });
    return "retried";
  },
  requeueJobsOwnedBy: async (
    _pool: unknown,
    _lockedByPrefix: string,
    _reason: string,
    _kinds: readonly string[],
    jobIds: readonly number[],
  ) => {
    shutdownRequeues.push(...jobIds);
    return jobIds.length;
  },
}));

const feedbackScheduling: boolean[] = [];
mock.module("@/worker/watchdog", () => ({
  watchdogPass: async (_now?: Date, { scheduleFeedback = true } = {}) => {
    feedbackScheduling.push(scheduleFeedback);
  },
}));

mock.module("@/lib/github/webhook-handler", () => ({
  dispatchWebhookDelivery: async (
    _event: string,
    _payload: unknown,
    options: Record<string, unknown>,
  ) => {
    webhookDispatchOptions = options;
    if (webhookDispatchError) throw webhookDispatchError;
  },
}));

mock.module("@/worker/review", () => ({
  ReviewPublicationReconciliationError:
    MockReviewPublicationReconciliationError,
  WorkerShutdownError: MockWorkerShutdownError,
  validateCheckRunCleanupPayload: (payload: Record<string, unknown>) => {
    if (payload.malformed === true) {
      throw new MockPermanentJobError(
        "check-run cleanup job payload is malformed",
      );
    }
  },
  runCheckRunCleanupJob: async () => {
    await cleanupRun?.();
  },
  runReviewJob: async (
    _payload: unknown,
    timing: { queuedAt: Date; startedAt: Date; lease?: ClaimedJob },
    processGroup: string,
    signal?: AbortSignal,
    onPublicationStarted?: () => void,
  ) => {
    reviewTiming = timing;
    reviewProcessGroup = processGroup;
    reviewSignal = signal;
    reviewPublicationStartedCallback = onPublicationStarted;
    await reviewRun?.();
  },
}));

mock.module("@/worker/respond", () => ({
  postRespondFailureComment: async () => undefined,
  runRespondFailureCommentJob: async () => {
    await respondFailureCommentRun?.();
  },
  runRespondDeliveryJob: async () => {
    await respondDeliveryRun?.();
  },
  runRespondJob: async () => {
    await respondRun?.();
  },
  runWebhookCommentJob: async () => {
    await webhookCommentRun?.();
  },
}));

mock.module("@/worker/github-reaction", () => ({
  runGithubReactionJob: async (payload: Record<string, unknown>) => {
    if (payload.malformed === true) {
      throw new Error("github reaction job payload is malformed");
    }
    await githubReactionRun?.();
  },
}));

mock.module("@/worker/hosted-provider-key-lifecycle", () => ({
  runHostedProviderKeyLifecycleJob: async () => {
    await hostedProviderKeyLifecycleRun?.();
  },
}));

mock.module("@/worker/billing-contact-verification", () => ({
  runBillingContactVerificationJob: async () => {
    await billingContactVerificationRun?.();
  },
}));

mock.module("@/worker/operator-alert", () => ({
  validateOperatorAlertPayload: () => undefined,
  runOperatorAlertJob: async () => {
    await operatorAlertRun?.();
    return { messageId: "operator-alert-message" };
  },
}));

mock.module("@/worker/gate-state-sync", () => ({
  runGateStateSyncJob: async () => {
    await gateStateSyncRun?.();
  },
}));

mock.module("@/lib/finding-feedback", () => ({
  reconcileFindingFeedbackReactions: async () => {
    await findingFeedbackRun?.();
  },
}));

const realReviewFeedback = await import("@/lib/review-feedback");
mock.module("@/lib/review-feedback", () => ({
  ...realReviewFeedback,
  reconcileReviewFeedback: async () => {
    await reviewFeedbackRun?.();
  },
}));

mock.module("@/worker/gate-enforcement-sweep", () => ({
  runGateEnforcementSweepJob: async () => null,
}));

const {
  drainQueueOnce,
  PROCESSABLE_JOB_KINDS,
  runClaimedJob,
  triggerQueueDrain,
  WEB_PROCESSABLE_JOB_KINDS,
} = await import("@/worker/runner");

function reviewJob(id: number): ClaimedJob {
  return {
    id,
    kind: "review",
    payload: {
      installationId: 42,
      repoFullName: "octo/repo",
      prNumber: 7,
      headSha: "head",
      baseSha: "base",
    },
    attempts: 1,
    maxAttempts: 3,
    createdAt: new Date("2026-07-10T12:00:00.000Z"),
    lockedAt: new Date("2026-07-10T12:00:05.000Z"),
    lockedBy: "test",
  };
}

beforeEach(() => {
  feedbackScheduling.length = 0;
  Object.assign(process.env, OLD_ENV);
  jobs.length = 0;
  completed.length = 0;
  failed.length = 0;
  finiteRetrySchedules.length = 0;
  failureFollowups.length = 0;
  permanentFailures.length = 0;
  failureDeadlines.length = 0;
  attemptPreservations.length = 0;
  sqlFailurePool = undefined;
  retriedIndefinitely.length = 0;
  shutdownRequeues.length = 0;
  claimCalls = 0;
  claimCapabilities.length = 0;
  claimOptions.length = 0;
  reviewRun = async () => undefined;
  respondRun = async () => undefined;
  respondDeliveryRun = async () => undefined;
  respondFailureCommentRun = async () => undefined;
  webhookCommentRun = async () => undefined;
  githubReactionRun = async () => undefined;
  hostedProviderKeyLifecycleRun = async () => undefined;
  billingContactVerificationRun = async () => undefined;
  billingSettlementRun = async () => undefined;
  operatorAlertRun = async () => undefined;
  customerNotificationEmailRun = async () => undefined;
  customerNotificationEmailFailures.length = 0;
  gateStateSyncRun = async () => undefined;
  publicationLifecycleActivated = true;
  gateJobLeaseActive = true;
  cleanupRun = async () => undefined;
  findingFeedbackRun = async () => undefined;
  reviewFeedbackRun = async () => undefined;
  webhookDeliveryLoadError = undefined;
  webhookDeliveryToLoad = undefined;
  webhookDispatchError = undefined;
  webhookDispatchOptions = undefined;
  webhookDeliveriesCompleted.length = 0;
  reviewTiming = undefined;
  reviewProcessGroup = undefined;
  reviewSignal = undefined;
  reviewPublicationStartedCallback = undefined;
  operationalFailures.length = 0;
  operationalWarnings.length = 0;
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in OLD_ENV)) delete process.env[key];
  }
  Object.assign(process.env, OLD_ENV);
});

describe("drainQueueOnce", () => {
  test("executes an admitted feedback review while new admission is disabled", async () => {
    const enabled = process.env.POSTIL_REVIEW_FEEDBACK_ENABLED;
    process.env.POSTIL_REVIEW_FEEDBACK_ENABLED = "0";
    try {
      await runClaimedJob({ ...reviewJob(71), kind: "review-feedback" }, "worker 0", "worker");
      expect(completed).toEqual([71]);
      expect(failed).toEqual([]);
    } finally {
      if (enabled === undefined) delete process.env.POSTIL_REVIEW_FEEDBACK_ENABLED;
      else process.env.POSTIL_REVIEW_FEEDBACK_ENABLED = enabled;
    }
  });

  test("forwards worker cancellation to review execution", async () => {
    const controller = new AbortController();
    const onPublicationStarted = () => undefined;
    await runClaimedJob(
      reviewJob(1),
      "worker 0",
      "worker",
      controller.signal,
      onPublicationStarted,
    );

    expect(reviewSignal).toBe(controller.signal);
    expect(reviewPublicationStartedCallback).toBe(onPublicationStarted);
  });

  test("requeues an interrupted review without consuming an attempt", async () => {
    const controller = new AbortController();
    controller.abort();
    reviewRun = async () => {
      throw new MockWorkerShutdownError(
        "review interrupted by worker shutdown",
      );
    };

    await runClaimedJob(reviewJob(7), "worker 0", "worker", controller.signal);

    expect(shutdownRequeues).toEqual([7]);
    expect(failed).toEqual([]);
    expect(completed).toEqual([]);
    expect(operationalWarnings).toEqual([]);
  });

  test("leaves a rehearsal recovery job claimed while the worker exits", async () => {
    reviewRun = async () => {
      throw new WorkerInterruptionRehearsalError(
        "20000000-0000-4000-8000-000000000012",
      );
    };

    await expect(runClaimedJob(reviewJob(17), "worker 0", "worker"))
      .rejects.toBeInstanceOf(WorkerInterruptionRehearsalError);
    expect(shutdownRequeues).toEqual([]);
    expect(retriedIndefinitely).toEqual([]);
    expect(failed).toEqual([]);
    expect(completed).toEqual([]);
  });

  test("retries staged publication reconciliation without exhausting attempts", async () => {
    reviewRun = async () => {
      throw new MockReviewPublicationReconciliationError(
        "exact terminal checks are not observable yet",
      );
    };

    await runClaimedJob(reviewJob(9), "worker 0", "worker");

    expect(retriedIndefinitely).toEqual([
      {
        id: 9,
        error: "exact terminal checks are not observable yet",
        startedAt: new Date("2026-08-27T18:30:00.000Z"),
      },
    ]);
    expect(failed).toEqual([]);
    expect(completed).toEqual([]);
  });

  test("does not mask an ordinary failure that races with shutdown", async () => {
    const controller = new AbortController();
    controller.abort();
    reviewRun = async () => {
      throw new Error("provider rejected the request");
    };

    await runClaimedJob(reviewJob(8), "worker 0", "worker", controller.signal);

    expect(shutdownRequeues).toEqual([]);
    expect(failed).toEqual([{ id: 8, error: "provider rejected the request" }]);
    expect(completed).toEqual([]);
  });

  test("fails deterministic review startup errors without retrying", async () => {
    reviewRun = async () => {
      throw new MockPermanentJobError(
        "review job cannot start: repository octo/repo is disabled",
      );
    };

    await runClaimedJob(reviewJob(8), "worker 0", "worker");

    expect(failed).toEqual([
      {
        id: 8,
        error: "review job cannot start: repository octo/repo is disabled",
      },
    ]);
    expect(permanentFailures).toEqual([8]);
    expect(completed).toEqual([]);
    expect(operationalFailures).toEqual(["job_permanently_failed"]);
  });

  test("reports a job ended by a documented bound as a warning, not a failure", async () => {
    reviewRun = async () => {
      throw new MockPermanentJobError(
        "review feedback context identity or bounds are invalid: exceeds 20 actionable threads",
      );
    };

    await runClaimedJob(reviewJob(8), "worker 0", "worker");

    // The job still ends in the failed state; only its classification changes.
    expect(failed).toEqual([
      {
        id: 8,
        error: "review feedback context identity or bounds are invalid: exceeds 20 actionable threads",
      },
    ]);
    expect(permanentFailures).toEqual([8]);
    expect(operationalFailures).toEqual([]);
    expect(operationalWarnings).toEqual(["job_ended_expectedly"]);
  });

  test("still reports an invalid feedback context without a bound as a failure", async () => {
    reviewRun = async () => {
      throw new MockPermanentJobError(
        "review feedback context identity or bounds are invalid",
      );
    };

    await runClaimedJob(reviewJob(8), "worker 0", "worker");

    expect(operationalFailures).toEqual(["job_permanently_failed"]);
    expect(operationalWarnings).toEqual([]);
  });

  test("worker shutdown drains, interrupts, and requeues only owned claims", () => {
    const worker = readFileSync("src/worker/index.ts", "utf8");
    const fly = readFileSync("fly.toml", "utf8");
    const shutdown = worker.slice(
      worker.indexOf("async function shutdown"),
      worker.indexOf("function jitter"),
    );
    const webhookRedeliveryLoop = worker.slice(
      worker.indexOf("async function webhookRedeliveryLoop"),
      worker.indexOf("function validatePostilBin"),
    );

    expect(worker).toContain(
      'readPositiveIntEnv("WORKER_SHUTDOWN_DRAIN_MS", 10_000)',
    );
    expect(worker).toContain(
      'readPositiveIntEnv("WORKER_SHUTDOWN_SETTLE_MS", 15_000)',
    );
    expect(worker).toContain("activeControllers.set(job.id, controller)");
    expect(worker).toContain("requeueableReviewIds.add(job.id)");
    expect(worker).toContain("requeueableReviewIds.delete(job.id)");
    // A claim that lands during shutdown is requeued before it is started.
    expect(worker).toContain('if (shuttingDown && outcome.status === "claimed")');
    expect(worker).toContain("[outcome.job.id]");
    expect(shutdown).toContain("controller.abort()");
    expect(shutdown).toContain("await waitForWorkerIdle(SHUTDOWN_SETTLE_MS)");
    expect(shutdown).toContain(
      "const activeReviewJobIds = [...activeControllers.keys()]",
    );
    expect(shutdown).toContain("requeueableReviewIds.has(jobId)");
    expect(shutdown).toContain("await requeueJobsOwnedBy(");
    expect(shutdown).toContain("`${workerId}#`");
    expect(shutdown).toContain('["review", FEEDBACK_REVIEW_JOB_KIND]');
    expect(shutdown.indexOf("controller.abort()")).toBeLessThan(
      shutdown.indexOf("await waitForWorkerIdle(SHUTDOWN_SETTLE_MS)"),
    );
    expect(
      shutdown.indexOf("await waitForWorkerIdle(SHUTDOWN_SETTLE_MS)"),
    ).toBeLessThan(shutdown.indexOf("await requeueJobsOwnedBy("));
    expect(webhookRedeliveryLoop).toContain(
      "if (!shuttingDown) {\n      await sleepUntilWebhookRedelivery",
    );
    expect(fly).toContain('kill_signal = "SIGTERM"');
    expect(fly).toContain('kill_timeout = "120s"');
  });

  test("hosted process launcher drops privileges and forwards termination", () => {
    const fly = readFileSync("fly.toml", "utf8");
    const dockerfile = readFileSync("Dockerfile", "utf8");
    const compose = readFileSync("docker-compose.yml", "utf8");
    const launcher = readFileSync("scripts/start-managed-process.ts", "utf8");
    const web = readFileSync("scripts/start-web.ts", "utf8");
    const webhook = readFileSync("src/lib/github/webhook-handler.ts", "utf8");

    expect(fly).toContain('web = "bun scripts/start-managed-process.ts web"');
    expect(fly).toContain('worker = "bun scripts/start-managed-process.ts worker"');
    expect(fly).toContain('monitor = "bun scripts/start-managed-process.ts monitor"');
    expect(dockerfile).toContain(
      'CMD ["bun", "scripts/start-managed-process.ts", "web"]',
    );
    expect(dockerfile).not.toContain("USER bun");
    expect(dockerfile).toContain("RUN chown bun:bun /app");
    expect(dockerfile).toContain("POSTIL_CACHE_DIR=/tmp/postil");
    expect(compose).toContain(
      'command: ["bun", "scripts/start-managed-process.ts", "worker"]',
    );
    expect(compose).toContain(
      'command: ["bun", "scripts/start-managed-process.ts", "monitor"]',
    );
    expect(launcher).toContain("process.setgid(targetGid)");
    expect(launcher).toContain("process.setuid(targetUid)");
    expect(launcher).toContain("process.setgroups([targetGid])");
    expect(launcher).toContain("actualUid !== targetUid");
    expect(launcher).toContain("actualGid !== targetGid");
    expect(launcher).toContain("supplementaryGroups.includes(0)");
    expect(launcher).toContain(
      "supplementaryGroups.some((group) => group !== targetGid)",
    );
    expect(launcher.indexOf("process.setgroups([targetGid])")).toBeLessThan(
      launcher.indexOf("process.setgid(targetGid)"),
    );
    expect(launcher.indexOf("process.setgid(targetGid)")).toBeLessThan(
      launcher.indexOf("process.setuid(targetUid)"),
    );
    expect(launcher).toContain('child.kill("SIGINT")');
    expect(launcher).toContain('child.kill("SIGTERM")');
    expect(launcher).toContain("const exitCode = await child.exited");
    expect(web).toContain("await startServer({");
    expect(web).toContain('process.env.POSTIL_BIND_HOST?.trim() || "0.0.0.0"');
    expect(web).not.toContain("process.env.HOSTNAME");
    expect(webhook).toContain("after(async () => {");
    expect(webhook).toContain("await drainWebhookDispatch(deliveryId");
  });

  test("leaves managed review and gate sync claims to workers that drain on shutdown", async () => {
    process.env.POSTIL_MANAGED_RELEASE = "1";
    await drainQueueOnce("managed-drain", { maxJobs: 1 });
    expect(feedbackScheduling).toEqual([false]);
    expect(claimCapabilities).toEqual([
      WEB_PROCESSABLE_JOB_KINDS.filter(
        (kind) => kind !== "review" && kind !== "review-feedback" && kind !== "gate-state-sync",
      ),
    ]);
    expect(PROCESSABLE_JOB_KINDS).toContain("review");
    expect(PROCESSABLE_JOB_KINDS).toContain("review-feedback");
    expect(PROCESSABLE_JOB_KINDS).toContain("gate-state-sync");
    expect(claimOptions).toEqual([{ excludePrivateWorkerRehearsals: true }]);
  });

  test("claims only job kinds implemented by this web release", async () => {
    delete process.env.POSTIL_MANAGED_RELEASE;
    expect(await drainQueueOnce("capability-drain", { maxJobs: 1 })).toBe(0);
    expect(feedbackScheduling).toEqual([true]);
    expect(claimCapabilities).toEqual([
      [
        "webhook-dispatch",
        "review",
        "review-feedback",
        "respond",
        "respond-delivery",
        "billing-contact-verification",
        "billing-settlement",
        "operator-alert",
        "customer-notification-email",
        "gate-state-sync",
        "check-run-cleanup",
        "respond-failure-comment",
        "webhook-comment",
        "github-reaction",
        "finding-feedback-reconciliation",
        "review-feedback-reconciliation",
      ],
    ]);
    expect(claimOptions).toEqual([{ excludePrivateWorkerRehearsals: true }]);
  });

  test("keeps hosted provider lifecycle mutations on the dedicated worker", async () => {
    expect(PROCESSABLE_JOB_KINDS).toContain("hosted-provider-key-lifecycle");
    expect(WEB_PROCESSABLE_JOB_KINDS).not.toContain(
      "hosted-provider-key-lifecycle" as never,
    );

    const job = reviewJob(91);
    job.kind = "hosted-provider-key-lifecycle";
    job.payload = {
      orgId: 42,
      releaseSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    };
    let called = false;
    hostedProviderKeyLifecycleRun = async () => {
      called = true;
    };

    await runClaimedJob(job, "provider-lifecycle", "worker");

    expect(called).toBe(true);
    expect(completed).toEqual([91]);
  });

  test("dispatches fixed webhook comments through a durable job", async () => {
    const job = reviewJob(2);
    job.kind = "webhook-comment";
    job.payload = {
      installationId: 42,
      repoFullName: "octo/repo",
      number: 7,
      body: "Review commands only work on pull requests.",
      sourceDeliveryId: "delivery-2",
    };
    let called = false;
    webhookCommentRun = async () => {
      called = true;
    };
    jobs.push(job);

    expect(await drainQueueOnce("test-drain", { maxJobs: 1 })).toBe(1);
    expect(called).toBe(true);
    expect(completed).toEqual([2]);
  });

  test("dispatches GitHub reaction acknowledgements through a durable job", async () => {
    const job = reviewJob(12);
    job.kind = "github-reaction";
    job.payload = { sourceDeliveryId: "reaction-delivery" };
    let called = false;
    githubReactionRun = async () => {
      called = true;
    };
    jobs.push(job);

    expect(await drainQueueOnce("reaction-drain", { maxJobs: 1 })).toBe(1);
    expect(called).toBe(true);
    expect(completed).toContain(12);
  });

  test("retries transient GitHub reaction failures indefinitely", async () => {
    const job = reviewJob(13);
    job.kind = "github-reaction";
    job.payload = { sourceDeliveryId: "reaction-delivery" };
    githubReactionRun = async () => {
      throw new Error("GitHub POST failed: HTTP 503 unavailable");
    };

    await runClaimedJob(job, "reaction-retry", "worker");
    expect(retriedIndefinitely).toEqual([
      { id: 13, error: "GitHub POST failed: HTTP 503 unavailable" },
    ]);
    expect(permanentFailures).toEqual([]);
  });

  test("fails malformed GitHub reaction jobs permanently", async () => {
    const job = reviewJob(14);
    job.kind = "github-reaction";
    job.payload = { malformed: true };

    await runClaimedJob(job, "reaction-malformed", "worker");
    expect(permanentFailures).toContain(14);
    expect(retriedIndefinitely).toEqual([]);
  });

  test("retries durable webhook dispatch until the delivery completes", async () => {
    const job = reviewJob(9);
    job.kind = "webhook-dispatch";
    job.payload = { deliveryId: "delivery-9" };
    job.attempts = job.maxAttempts;
    webhookDeliveryLoadError = new Error("database temporarily unavailable");

    await runClaimedJob(job, "worker 0", "worker");

    expect(retriedIndefinitely).toEqual([
      { id: 9, error: "database temporarily unavailable" },
    ]);
    expect(failed).toEqual([]);
    expect(operationalWarnings).toEqual(["job_retrying"]);
  });

  test("passes the claimed attempt into webhook state evaluation", async () => {
    const job = reviewJob(24);
    job.kind = "webhook-dispatch";
    job.payload = { deliveryId: "delivery-24" };
    job.attempts = 3;
    webhookDeliveryToLoad = {
      deliveryId: "delivery-24",
      event: "pull_request",
      action: "reopened",
      payload: {},
    };

    await runClaimedJob(job, "worker 0", "worker");

    expect(webhookDispatchOptions).toEqual({
      deliveryId: "delivery-24",
      triggerFollowupDrain: false,
      attempt: 3,
    });
    expect(webhookDeliveriesCompleted).toEqual(["delivery-24"]);
    expect(completed).toEqual([24]);
    expect(retriedIndefinitely).toEqual([]);
    expect(failed).toEqual([]);
  });

  test("uses finite queue backoff for equal-second webhook ambiguity", async () => {
    webhookDispatchError = new MockBoundedJobRetryError(
      "GitHub pull request octo/repo#7 has not converged for closed",
    );

    for (const attempts of [1, 2]) {
      const job = reviewJob(24 + attempts);
      job.kind = "webhook-dispatch";
      job.payload = { deliveryId: `delivery-${24 + attempts}` };
      job.attempts = attempts;
      webhookDeliveryToLoad = {
        deliveryId: `delivery-${24 + attempts}`,
        event: "pull_request",
        action: "closed",
        payload: {},
      };
      await runClaimedJob(job, "worker 0", "worker");
    }

    expect(webhookDeliveriesCompleted).toEqual([]);
    expect(failed).toEqual([
      {
        id: 25,
        error: "GitHub pull request octo/repo#7 has not converged for closed",
      },
      {
        id: 26,
        error: "GitHub pull request octo/repo#7 has not converged for closed",
      },
    ]);
    expect(finiteRetrySchedules).toEqual([
      { id: 25, attempts: 1, maxAttempts: 3, delayMs: 30_000 },
      { id: 26, attempts: 2, maxAttempts: 3, delayMs: 60_000 },
    ]);
    expect(retriedIndefinitely).toEqual([]);
    expect(operationalWarnings).toEqual(["job_retrying", "job_retrying"]);
  });

  test("completes a webhook delivery whose forge target stays gone", async () => {
    const job = reviewJob(21);
    job.kind = "webhook-dispatch";
    job.payload = { deliveryId: "delivery-21" };
    job.attempts = 2;
    webhookDeliveryToLoad = {
      deliveryId: "delivery-21",
      event: "pull_request",
      action: "opened",
      payload: {},
    };
    webhookDispatchError = new MockGitHubHttpError(
      404,
      "GitHub GET /repos/acme/deleted/pulls/1 failed: HTTP 404",
    );

    await runClaimedJob(job, "worker 0", "worker");

    expect(webhookDeliveriesCompleted).toEqual(["delivery-21"]);
    expect(failed).toEqual([]);
    expect(retriedIndefinitely).toEqual([]);
  });

  test("retries a first-attempt 404 before treating the target as gone", async () => {
    const job = reviewJob(23);
    job.kind = "webhook-dispatch";
    job.payload = { deliveryId: "delivery-23" };
    job.attempts = 1;
    webhookDeliveryToLoad = {
      deliveryId: "delivery-23",
      event: "pull_request",
      action: "opened",
      payload: {},
    };
    webhookDispatchError = new MockGitHubHttpError(
      404,
      "GitHub GET /repos/acme/fresh/pulls/1 failed: HTTP 404",
    );

    await runClaimedJob(job, "worker 0", "worker");

    expect(webhookDeliveriesCompleted).toEqual([]);
    expect(retriedIndefinitely).toEqual([
      { id: 23, error: "GitHub GET /repos/acme/fresh/pulls/1 failed: HTTP 404" },
    ]);
    expect(failed).toEqual([]);
  });

  test("keeps retrying a webhook dispatch on a transient forge error", async () => {
    const job = reviewJob(22);
    job.kind = "webhook-dispatch";
    job.payload = { deliveryId: "delivery-22" };
    webhookDeliveryToLoad = {
      deliveryId: "delivery-22",
      event: "pull_request",
      action: "opened",
      payload: {},
    };
    webhookDispatchError = new MockGitHubHttpError(
      503,
      "GitHub GET /repos/acme/live/pulls/1 failed: HTTP 503",
    );

    await runClaimedJob(job, "worker 0", "worker");

    expect(webhookDeliveriesCompleted).toEqual([]);
    expect(retriedIndefinitely).toEqual([
      { id: 22, error: "GitHub GET /repos/acme/live/pulls/1 failed: HTTP 503" },
    ]);
    expect(failed).toEqual([]);
  });

  test("fails an orphaned webhook dispatch instead of retrying forever", async () => {
    const job = reviewJob(10);
    job.kind = "webhook-dispatch";
    job.payload = { deliveryId: "delivery-10" };
    webhookDeliveryLoadError = new MockWebhookDeliveryStateError(
      "webhook delivery delivery-10 is missing",
    );

    await runClaimedJob(job, "worker 0", "worker");

    expect(failed).toEqual([
      { id: 10, error: "webhook delivery delivery-10 is missing" },
    ]);
    expect(retriedIndefinitely).toEqual([]);
    expect(operationalFailures).toEqual(["job_permanently_failed"]);
  });

  test("dispatches durable respond delivery jobs independently", async () => {
    const job = reviewJob(1);
    job.kind = "respond-delivery";
    job.payload = { respondJobId: 7 };
    let called = false;
    respondDeliveryRun = async () => {
      called = true;
    };
    jobs.push(job);

    expect(await drainQueueOnce("test-drain", { maxJobs: 1 })).toBe(1);
    expect(called).toBe(true);
    expect(completed).toEqual([1]);
  });

  test("queues a respond failure comment in the terminal job transition", async () => {
    const job = reviewJob(12);
    job.kind = "respond";
    job.attempts = job.maxAttempts;
    job.payload = {
      installationId: 42,
      repoFullName: "octo/repo",
      number: 7,
      isPr: true,
      comment: "@postil explain",
    };
    respondRun = async () => {
      throw new Error("provider request failed");
    };

    await runClaimedJob(job, "worker 0", "worker");

    expect(failed).toEqual([{ id: 12, error: "provider request failed" }]);
    expect(failureFollowups).toEqual([{ ...job.payload, respondJobId: 12 }]);
  });

  test("dispatches durable billing contact verification jobs", async () => {
    const job = reviewJob(1);
    job.kind = "billing-contact-verification";
    job.payload = { orgId: 7, tokenDigest: "a".repeat(43) };
    let called = false;
    billingContactVerificationRun = async () => {
      called = true;
    };
    jobs.push(job);

    expect(await drainQueueOnce("test-drain", { maxJobs: 1 })).toBe(1);
    expect(called).toBe(true);
    expect(completed).toEqual([1]);
  });

  test("dispatches durable operator alert jobs", async () => {
    const job = reviewJob(1);
    job.kind = "operator-alert";
    job.payload = {
      event: "trial_started",
      eventKey: "trial-started:7",
      orgId: 7,
    };
    let called = false;
    operatorAlertRun = async () => {
      called = true;
    };
    jobs.push(job);

    expect(await drainQueueOnce("test-drain", { maxJobs: 1 })).toBe(1);
    expect(called).toBe(true);
    expect(completed).toEqual([1]);
  });

  test("dispatches durable customer notification email jobs", async () => {
    process.env.POSTIL_PUBLIC_URL = "https://postil.dev";
    process.env.BREVO_API_KEY = "test-api-key";
    const job = reviewJob(1);
    job.kind = "customer-notification-email";
    job.payload = { deliveryId: "00000000-0000-4000-8000-000000000001" };
    let called = false;
    customerNotificationEmailRun = async () => {
      called = true;
    };
    jobs.push(job);

    expect(await drainQueueOnce("test-drain", { maxJobs: 1 })).toBe(1);
    expect(called).toBe(true);
    expect(completed).toEqual([1]);
  });

  test("records terminal customer notification email delivery failure", async () => {
    process.env.POSTIL_PUBLIC_URL = "https://postil.dev";
    process.env.BREVO_API_KEY = "test-api-key";
    const job = reviewJob(2);
    job.kind = "customer-notification-email";
    job.attempts = job.maxAttempts;
    job.payload = { deliveryId: "00000000-0000-4000-8000-000000000002" };
    customerNotificationEmailRun = async () => {
      throw new Error("customer email transport failed");
    };

    await runClaimedJob(job, "worker 0", "worker");

    expect(failed).toEqual([
      { id: 2, error: "customer email transport failed" },
    ]);
    expect(customerNotificationEmailFailures).toEqual([
      { payload: job.payload, terminal: true },
    ]);
  });

  test("records missing customer email configuration without escaping the worker loop", async () => {
    delete process.env.POSTIL_PUBLIC_URL;
    delete process.env.BREVO_API_KEY;
    const job = reviewJob(3);
    job.kind = "customer-notification-email";
    job.attempts = job.maxAttempts;
    job.payload = { deliveryId: "00000000-0000-4000-8000-000000000003" };
    jobs.push(job);

    expect(await drainQueueOnce("test-drain", { maxJobs: 1 })).toBe(1);
    expect(failed).toHaveLength(1);
    expect(failed[0]?.id).toBe(3);
    expect(failed[0]?.error).toContain(
      "Missing required environment variable POSTIL_PUBLIC_URL",
    );
    expect(customerNotificationEmailFailures).toEqual([
      { payload: job.payload, terminal: true },
    ]);
  });

  test("dispatches durable billing settlement jobs", async () => {
    const job = reviewJob(1);
    job.kind = "billing-settlement";
    job.payload = { settlementId: "00000000-0000-4000-8000-000000000001" };
    let called = false;
    billingSettlementRun = async () => {
      called = true;
    };
    jobs.push(job);

    expect(await drainQueueOnce("test-drain", { maxJobs: 1 })).toBe(1);
    expect(called).toBe(true);
    expect(completed).toEqual([1]);
  });

  test("dispatches durable gate state synchronization jobs", async () => {
    const job = reviewJob(1);
    job.kind = "gate-state-sync";
    job.payload = {
      reviewId: 7,
      reviewPublicId: "00000000-0000-4000-8000-000000000007",
    };
    let called = false;
    gateStateSyncRun = async () => {
      called = true;
    };
    jobs.push(job);

    expect(await drainQueueOnce("test-drain", { maxJobs: 1 })).toBe(1);
    expect(called).toBe(true);
    expect(completed).toEqual([1]);
  });

  test("parks gate synchronization while lifecycle publication is dark", async () => {
    const job = reviewJob(1);
    job.kind = "gate-state-sync";
    job.payload = {
      reviewId: 7,
      reviewPublicId: "00000000-0000-4000-8000-000000000007",
    };
    publicationLifecycleActivated = false;
    let called = false;
    gateStateSyncRun = async () => {
      called = true;
    };
    jobs.push(job);

    expect(await drainQueueOnce("test-drain", { maxJobs: 1 })).toBe(1);
    expect(called).toBe(false);
    expect(completed).toEqual([]);
    expect(retriedIndefinitely).toEqual([
      {
        id: 1,
        error: "publication lifecycle release is awaiting activation",
        startedAt: job.lockedAt,
      },
    ]);
  });

  test("does not publish from a gate claim recovered during activation", async () => {
    const job = reviewJob(1);
    job.kind = "gate-state-sync";
    job.payload = {
      reviewId: 7,
      reviewPublicId: "00000000-0000-4000-8000-000000000007",
    };
    gateJobLeaseActive = false;
    let called = false;
    gateStateSyncRun = async () => {
      called = true;
    };
    jobs.push(job);

    expect(await drainQueueOnce("test-drain", { maxJobs: 1 })).toBe(1);
    expect(called).toBe(false);
    expect(completed).toEqual([1]);
  });

  test("retries gate state synchronization through transient outages", async () => {
    const job = reviewJob(1);
    job.kind = "gate-state-sync";
    job.payload = {
      reviewId: 7,
      reviewPublicId: "00000000-0000-4000-8000-000000000007",
    };
    gateStateSyncRun = async () => {
      throw new Error("GitHub PATCH timed out");
    };
    jobs.push(job);

    expect(await drainQueueOnce("test-drain", { maxJobs: 1 })).toBe(1);
    expect(retriedIndefinitely).toEqual([
      { id: 1, error: "GitHub PATCH timed out" },
    ]);
    expect(failed).toEqual([]);
    expect(operationalWarnings).toEqual(["job_retrying"]);
  });

  test("dispatches durable check-run cleanup jobs", async () => {
    const job = reviewJob(1);
    job.kind = "check-run-cleanup";
    job.payload = {
      installationId: 42,
      repoFullName: "octo/repo",
      advisoryCheckRunId: 101,
      gateCheckRunId: 102,
      message: "watchdog: deadline exceeded",
    };
    let called = false;
    cleanupRun = async () => {
      called = true;
    };
    jobs.push(job);

    expect(await drainQueueOnce("test-drain", { maxJobs: 1 })).toBe(1);
    expect(called).toBe(true);
    expect(completed).toEqual([1]);
  });

  test("fails terminal check reconciliation when its retry budget is exhausted", async () => {
    const job = reviewJob(2);
    job.kind = "check-run-cleanup";
    job.attempts = job.maxAttempts;
    job.payload = {
      installationId: 42,
      repoFullName: "octo/repo",
      advisoryCheckRunId: 101,
      gateCheckRunId: 102,
      message: "GitHub 503",
    };
    cleanupRun = async () => {
      throw new Error(
        "check-run cleanup remains incomplete: ambiguous gate check-run postil:run:gate is not visible on GitHub",
      );
    };

    await runClaimedJob(job, "worker 0", "worker");

    expect(retriedIndefinitely).toEqual([]);
    expect(failed).toEqual([
      {
        id: 2,
        error:
          "check-run cleanup remains incomplete: ambiguous gate check-run postil:run:gate is not visible on GitHub",
      },
    ]);
    expect(operationalFailures).toEqual(["job_permanently_failed"]);
  });

  test("rejects malformed terminal cleanup instead of retrying forever", async () => {
    const job = reviewJob(3);
    job.kind = "check-run-cleanup";
    job.payload = { malformed: true };

    await runClaimedJob(job, "worker 0", "worker");

    expect(permanentFailures).toEqual([3]);
    expect(retriedIndefinitely).toEqual([]);
  });

  test("dispatches durable respond failure comment jobs", async () => {
    const job = reviewJob(1);
    job.kind = "respond-failure-comment";
    job.payload = {
      installationId: 42,
      repoFullName: "octo/repo",
      number: 7,
      isPr: true,
      comment: "@postil please look",
    };
    let called = false;
    respondFailureCommentRun = async () => {
      called = true;
    };
    jobs.push(job);

    expect(await drainQueueOnce("test-drain", { maxJobs: 1 })).toBe(1);
    expect(called).toBe(true);
    expect(completed).toEqual([1]);
  });

  test("processes no more than maxJobs", async () => {
    const first = reviewJob(1);
    first.receiptClaim = Object.freeze({ jobId: "1", receiptId: String(Date.now()) });
    jobs.push(first, reviewJob(2));

    const drained = await drainQueueOnce("test-drain", {
      maxJobs: 1,
      deadlineMs: 60_000,
    });

    expect(drained).toBe(1);
    expect(completed).toEqual([1]);
    expect(jobs.map((job) => job.id)).toEqual([2]);
    expect(reviewTiming).toEqual({
      queuedAt: new Date("2026-07-10T12:00:00.000Z"),
      startedAt: new Date("2026-07-10T12:00:05.000Z"),
      lease: expect.objectContaining({ id: 1, lockedBy: "test", receiptClaim: first.receiptClaim }),
    });
    expect(reviewProcessGroup).toBe("web");
  });

  test("redacts secret-looking tokens from the error handed to failJob and the log", async () => {
    jobs.push(reviewJob(1));
    const token = "ghs_abcdefghijklmnopqrstuvwxyz0123456789";
    reviewRun = async () => {
      throw new Error(`upstream rejected credential ${token}`);
    };
    const logged: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map((a) => String(a)).join(" "));
    };
    try {
      await drainQueueOnce("redact-drain", { maxJobs: 1, deadlineMs: 60_000 });
    } finally {
      console.error = realError;
    }

    expect(failed).toHaveLength(1);
    expect(failed[0]!.error).not.toContain(token);
    expect(failed[0]!.error).toContain("[redacted github token]");
    expect(logged.join("\n")).not.toContain(token);
    expect(operationalFailures).toEqual(["job_permanently_failed"]);
  });

  test("stops after the drain deadline before claiming another job", async () => {
    jobs.push(reviewJob(1), reviewJob(2));
    const realNow = Date.now;
    let now = 0;
    Date.now = () => now;
    reviewRun = async () => {
      now = 2_000;
    };
    try {
      const drained = await drainQueueOnce("deadline-drain", {
        maxJobs: 2,
        deadlineMs: 1_000,
      });
      expect(drained).toBe(1);
      expect(completed).toEqual([1]);
      expect(jobs.map((job) => job.id)).toEqual([2]);
    } finally {
      Date.now = realNow;
    }
  });
});

describe("triggerQueueDrain", () => {
  test("does nothing when webhook drain is disabled", async () => {
    process.env.POSTIL_WEBHOOK_DRAIN_ENABLED = "0";
    jobs.push(reviewJob(1));

    triggerQueueDrain("disabled");
    await Promise.resolve();

    expect(claimCalls).toBe(0);
    expect(completed).toEqual([]);
  });

  test("coalesces triggers during one drain into one bounded follow-up", async () => {
    process.env.POSTIL_WEBHOOK_DRAIN_ENABLED = "1";
    jobs.push(reviewJob(1), reviewJob(2));
    const releases: Array<() => void> = [];
    reviewRun = () =>
      new Promise<void>((resolve) => {
        releases.push(resolve);
      });

    triggerQueueDrain("enabled");
    triggerQueueDrain("enabled");
    triggerQueueDrain("enabled");
    await waitFor(() => claimCalls === 1 && releases.length === 1);

    expect(claimCalls).toBe(1);
    releases.shift()!();
    await waitFor(() => claimCalls === 2 && releases.length === 1);
    expect(completed).toEqual([1]);

    releases.shift()!();
    await waitFor(() => completed.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(claimCalls).toBe(2);
    expect(completed).toEqual([1, 2]);
  });

  test("starts a new drain for a trigger after the prior drain settles", async () => {
    process.env.POSTIL_WEBHOOK_DRAIN_ENABLED = "1";
    jobs.push(reviewJob(1));

    triggerQueueDrain("first");
    await waitFor(() => completed.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 0));

    jobs.push(reviewJob(2));
    triggerQueueDrain("after-settlement");
    await waitFor(() => completed.length === 2);

    expect(completed).toEqual([1, 2]);
  });
});

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("condition was not met");
}


describe("GitHub rate-limit finite runner handoff", () => {
  test("an ambiguous create preserves the lookup reset for the review retry", async () => {
    const original = globalThis.fetch;
    const reset = Math.floor(Date.now() / 1000) + 600;
    const methods: string[] = [];
    globalThis.fetch = (async (_url, init) => {
      methods.push(String(init?.method));
      if (init?.method === "POST") throw new TypeError("lost response");
      return new Response("limited", { status: 403, headers: {
        "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset),
      } });
    }) as typeof fetch;
    reviewRun = async () => {
      await createCheckRun(crypto.randomUUID(), "octo/repo", "postil/review", "a".repeat(40), {
        externalId: "postil:synthetic:review",
      });
    };
    try {
      await runClaimedJob(reviewJob(209), "rate-worker", "worker");
      expect(methods).toEqual(["POST", "GET"]);
      expect(failed[0]?.error).toContain("create=transport lookup=http_403");
      expect(failureDeadlines).toEqual([new Date(reset * 1000 + 1000)]);
      expect(attemptPreservations).toEqual([undefined]);
    } finally { globalThis.fetch = original; }
  });

  test("cleanup respects the latest nested reset without refunding attempts", async () => {
    const reset = new Date(Date.now() + 600_000);
    cleanupRun = async () => {
      throw new AggregateError([
        new AggregateError([new GitHubHttpError(429, "limited", reset)]),
        new GitHubHttpError(403, "limited", new Date(Date.now() + 90_000)),
        new GitHubHttpError(403, "permission denied"),
        new GitHubHttpError(429, "bad reset", new Date(NaN)),
        new Error("lookup incomplete"),
      ]);
    };
    await runClaimedJob({ ...reviewJob(207), kind: "check-run-cleanup" }, "rate-worker", "worker");
    expect(failureDeadlines).toEqual([reset]);
    expect(attemptPreservations).toEqual([undefined]);
    expect(retriedIndefinitely).toEqual([]);
  });

  for (const kind of ["review", "review-feedback"] as const) {
    test(`${kind} passes the real rejected check deadline to failJob`, async () => {
      const originalFetch = globalThis.fetch;
      const reset = Math.floor(Date.now() / 1000) + 600;
      let requests = 0;
      globalThis.fetch = (async () => {
        requests += 1;
        return new Response("API rate limit exceeded", { status: 403, headers: {
          "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset),
        } });
      }) as unknown as typeof fetch;
      reviewRun = async () => {
        await createCheckRun(crypto.randomUUID(), "octo/repo", "postil/review", "a".repeat(40), {
          externalId: "postil:synthetic:review",
        });
      };
      try {
        await runClaimedJob({ ...reviewJob(201), kind }, "rate-worker", "worker");
        expect(failureDeadlines).toEqual([new Date(reset * 1000 + 1000)]);
        expect(failed).toHaveLength(1);
        expect(permanentFailures).toEqual([]);
        expect(retriedIndefinitely).toEqual([]);
        expect(completed).toEqual([]);
        expect(requests).toBe(1);
      } finally { globalThis.fetch = originalFetch; }
    });
  }

  for (const retryAt of [undefined, new Date(NaN)]) {
    test(`ignores ${retryAt === undefined ? "missing" : "invalid"} deadlines`, async () => {
      reviewRun = async () => { throw new GitHubHttpError(403, "permission denied", retryAt); };
      await runClaimedJob(reviewJob(202), "rate-worker", "worker");
      expect(failureDeadlines).toEqual([undefined]);
      expect(retriedIndefinitely).toEqual([]);
    });
  }

  test("other ordinary finite job kinds do not acquire the review deadline option", async () => {
    respondRun = async () => { throw new GitHubHttpError(429, "rate limited", new Date(Date.now() + 600_000)); };
    await runClaimedJob({ ...reviewJob(203), kind: "respond" }, "rate-worker", "worker");
    expect(failureDeadlines).toEqual([undefined]);
    expect(failureFollowups).toHaveLength(1);
  });

  const findingFeedbackJob = (id: number): ClaimedJob => ({
    ...reviewJob(id),
    kind: "finding-feedback-reconciliation",
    payload: { findingPublicationId: 7 },
    maxAttempts: 5,
  });

  for (const [label, offsetMs, waits] of [
    ["future", 600_000, true],
    ["absent", undefined, false],
    ["invalid", Number.NaN, false],
    ["past", -60_000, false],
    ["beyond one hour", 2 * 60 * 60_000, false],
  ] as const) {
    test(`finding feedback reconciliation ${label} rate limit ${waits ? "waits without spending an attempt" : "keeps ordinary retries"}`, async () => {
      const retryAt = offsetMs === undefined ? undefined : new Date(Date.now() + offsetMs);
      findingFeedbackRun = async () => {
        throw new GitHubHttpError(403, "API rate limit exceeded", retryAt);
      };
      await runClaimedJob(findingFeedbackJob(204), "rate-worker", "worker");
      expect(failed).toHaveLength(1);
      expect(failureDeadlines).toEqual([waits ? retryAt : undefined]);
      expect(attemptPreservations).toEqual([waits ? true : undefined]);
      expect(permanentFailures).toEqual([]);
      expect(retriedIndefinitely).toEqual([]);
      expect(completed).toEqual([]);
    });
  }

  test("finding feedback reconciliation keeps its attempt for other errors", async () => {
    findingFeedbackRun = async () => { throw new Error("GitHub feedback authorization is unavailable"); };
    await runClaimedJob(findingFeedbackJob(205), "rate-worker", "worker");
    expect(failureDeadlines).toEqual([undefined]);
    expect(attemptPreservations).toEqual([undefined]);
  });

  const reviewFeedbackJob = (id: number): ClaimedJob => ({
    ...reviewJob(id),
    kind: "review-feedback-reconciliation",
    payload: { githubRepoId: 71, installationId: 81, prNumber: 17 },
    maxAttempts: 5,
  });

  for (const [label, offsetMs, waits] of [
    ["future", 600_000, true],
    ["absent", undefined, false],
    ["invalid", Number.NaN, false],
    ["past", -60_000, false],
    ["beyond one hour", 2 * 60 * 60_000, false],
  ] as const) {
    test(`review feedback reconciliation ${label} rate limit ${waits ? "waits without spending an attempt" : "keeps ordinary retries"}`, async () => {
      const retryAt = offsetMs === undefined ? undefined : new Date(Date.now() + offsetMs);
      reviewFeedbackRun = async () => {
        throw new GitHubHttpError(403, "GitHub org membership lookup rate limited", retryAt);
      };
      await runClaimedJob(reviewFeedbackJob(206), "rate-worker", "worker");
      expect(failed).toHaveLength(1);
      expect(failureDeadlines).toEqual([waits ? retryAt : undefined]);
      expect(attemptPreservations).toEqual([waits ? true : undefined]);
      expect(permanentFailures).toEqual([]);
      expect(retriedIndefinitely).toEqual([]);
      expect(completed).toEqual([]);
    });
  }

  test("review feedback reconciliation keeps ordinary failures for an unconfirmed authority", async () => {
    reviewFeedbackRun = async () => { throw new Error("review feedback actor authority is unavailable"); };
    await runClaimedJob(reviewFeedbackJob(207), "rate-worker", "worker");
    expect(failed).toEqual([{ id: 207, error: "review feedback actor authority is unavailable" }]);
    expect(failureDeadlines).toEqual([undefined]);
    expect(attemptPreservations).toEqual([undefined]);
    expect(permanentFailures).toEqual([]);
    expect(retriedIndefinitely).toEqual([]);
    expect(completed).toEqual([]);
  });

});


for (const kind of ["review", "review-feedback", "check-run-cleanup"] as const) {
  const retainedSqlTest = process.env.POSTIL_TEST_DATABASE_URL && process.env.POSTIL_KEEP_TEST_DATABASE === "1" ? test : test.skip;
  retainedSqlTest(`GitHub rate-limit ${kind} pipeline persists the rejected check deadline through runner into PostgreSQL`, async () => {
    const db = await createEphemeralDatabase("rate_runner");
    const originalFetch = globalThis.fetch;
    const reset = Math.floor(Date.now() / 1000) + 600;
    try {
      const id = await sqlQueue.enqueueJob(db.pool, kind, { installationId: 42 });
      const job = (await sqlQueue.claimJob(db.pool, "rate-pipeline", [kind]))!;
      expect(job.id).toBe(id);
      sqlFailurePool = db.pool;
      let requests = 0;
      globalThis.fetch = (async () => {
        requests += 1;
        return new Response("synthetic quota rejection", { status: 403, headers: {
          "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset),
        } });
      }) as unknown as typeof fetch;
      cleanupRun = async () => {
        try {
          await findCheckRunByExternalId(crypto.randomUUID(), "octo/repo", "a".repeat(40), "postil/review", "postil:synthetic:review");
        } catch (error) {
          throw new AggregateError([error], "check-run cleanup remains incomplete");
        }
      };
      reviewRun = async () => {
        await createCheckRun(crypto.randomUUID(), "octo/repo", "postil/review", "a".repeat(40), {
          externalId: "postil:synthetic:review",
        });
      };
      await runClaimedJob(job, "rate-pipeline", "worker");
      expect(requests).toBe(1);
      expect(failureDeadlines).toEqual([new Date(reset * 1000 + 1000)]);
      const row = (await db.pool.query("SELECT status, attempts, max_attempts, run_after, locked_by FROM jobs WHERE id = $1", [id])).rows[0];
      expect(row).toMatchObject({ status: "queued", attempts: 1, max_attempts: 3, locked_by: null });
      expect(row.run_after.getTime()).toBeGreaterThanOrEqual(reset * 1000 + 1000);
      expect(row.run_after.getTime()).toBeLessThanOrEqual(reset * 1000 + 2000);
      expect(await sqlQueue.claimJob(db.pool, "early-pipeline", [kind])).toBeNull();
      expect(retriedIndefinitely).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
      sqlFailurePool = undefined;
      await db.drop();
      process.stderr.write(`Preserved pipeline test database ${db.databaseName}\n`);
    }
  }, 60_000);
}

const retainedFindingFeedbackSqlTest = process.env.POSTIL_TEST_DATABASE_URL && process.env.POSTIL_KEEP_TEST_DATABASE === "1" ? test : test.skip;
retainedFindingFeedbackSqlTest("GitHub rate-limit finding reconciliation pipeline waits for the reset without spending attempts", async () => {
  const db = await createEphemeralDatabase("rate_finding_feedback");
  const originalFetch = globalThis.fetch;
  const reset = Math.floor(Date.now() / 1000) + 600;
  try {
    sqlFailurePool = db.pool;
    const id = await sqlQueue.enqueueJob(db.pool, "finding-feedback-reconciliation", { findingPublicationId: 7 });
    findingFeedbackRun = async () => {
      throw new GitHubHttpError(403, "API rate limit exceeded", new Date(reset * 1000 + 1000));
    };
    for (const worker of ["rate-pipeline", "rate-pipeline-again"]) {
      const job = (await sqlQueue.claimJob(db.pool, worker, ["finding-feedback-reconciliation"]))!;
      expect(job.id).toBe(id);
      expect(job.attempts).toBe(1);
      await runClaimedJob(job, worker, "worker");
      const row = (await db.pool.query("SELECT status, attempts, run_after, locked_by FROM jobs WHERE id = $1", [id])).rows[0];
      expect(row).toMatchObject({ status: "queued", attempts: 0, locked_by: null });
      expect(row.run_after.getTime()).toBeGreaterThanOrEqual(reset * 1000 + 1000);
      expect(row.run_after.getTime()).toBeLessThanOrEqual(reset * 1000 + 2000);
      expect(await sqlQueue.claimJob(db.pool, "early-pipeline", ["finding-feedback-reconciliation"])).toBeNull();
      await db.pool.query("UPDATE jobs SET run_after = now() WHERE id = $1", [id]);
    }

    findingFeedbackRun = async () => { throw new Error("GitHub feedback authorization is unavailable"); };
    const job = (await sqlQueue.claimJob(db.pool, "rate-pipeline", ["finding-feedback-reconciliation"]))!;
    expect(job.attempts).toBe(1);
    await runClaimedJob(job, "rate-pipeline", "worker");
    const row = (await db.pool.query("SELECT status, attempts, locked_by FROM jobs WHERE id = $1", [id])).rows[0];
    expect(row).toEqual({ status: "queued", attempts: 1, locked_by: null });
    expect(retriedIndefinitely).toEqual([]);
  } finally {
    globalThis.fetch = originalFetch;
    sqlFailurePool = undefined;
    await db.drop();
    process.stderr.write(`Preserved pipeline test database ${db.databaseName}\n`);
  }
}, 60_000);

const retainedReviewFeedbackSqlTest = process.env.POSTIL_TEST_DATABASE_URL && process.env.POSTIL_KEEP_TEST_DATABASE === "1" ? test : test.skip;
retainedReviewFeedbackSqlTest("GitHub rate-limit review feedback thread read waits for the reset without spending attempts", async () => {
  const db = await createEphemeralDatabase("rate_review_feedback");
  const originalFetch = globalThis.fetch;
  const reset = Math.floor(Date.now() / 1000) + 600;
  try {
    sqlFailurePool = db.pool;
    const id = await sqlQueue.enqueueJob(db.pool, "review-feedback-reconciliation", { githubRepoId: 71, installationId: 81, prNumber: 17 });
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      return new Response("API rate limit exceeded", { status: 403, headers: {
        "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset),
      } });
    }) as unknown as typeof fetch;
    // The real thread read classifies the response; only the job wrapper is the test double.
    reviewFeedbackRun = async () => {
      await readGitHubReviewFeedback(crypto.randomUUID(), { id: 71, fullName: "octo/repository" }, 17, new Set([4_000_000_001]));
    };
    for (const worker of ["rate-pipeline", "rate-pipeline-again"]) {
      const job = (await sqlQueue.claimJob(db.pool, worker, ["review-feedback-reconciliation"]))!;
      expect(job.id).toBe(id);
      expect(job.attempts).toBe(1);
      await runClaimedJob(job, worker, "worker");
      const row = (await db.pool.query("SELECT status, attempts, run_after, locked_by FROM jobs WHERE id = $1", [id])).rows[0];
      expect(row).toMatchObject({ status: "queued", attempts: 0, locked_by: null });
      expect(row.run_after.getTime()).toBeGreaterThanOrEqual(reset * 1000 + 1000);
      expect(row.run_after.getTime()).toBeLessThanOrEqual(reset * 1000 + 2000);
      expect(await sqlQueue.claimJob(db.pool, "early-pipeline", ["review-feedback-reconciliation"])).toBeNull();
      await db.pool.query("UPDATE jobs SET run_after = now() WHERE id = $1", [id]);
    }
    expect(requests).toBe(2);

    globalThis.fetch = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
    const job = (await sqlQueue.claimJob(db.pool, "rate-pipeline", ["review-feedback-reconciliation"]))!;
    expect(job.attempts).toBe(1);
    await runClaimedJob(job, "rate-pipeline", "worker");
    const row = (await db.pool.query("SELECT status, attempts, locked_by FROM jobs WHERE id = $1", [id])).rows[0];
    expect(row).toEqual({ status: "queued", attempts: 1, locked_by: null });
    expect(retriedIndefinitely).toEqual([]);
  } finally {
    globalThis.fetch = originalFetch;
    sqlFailurePool = undefined;
    await db.drop();
    process.stderr.write(`Preserved pipeline test database ${db.databaseName}\n`);
  }
}, 60_000);
