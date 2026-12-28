import { hostname } from "node:os";

import { closeDb, getPool } from "@/lib/db";
import { normalizeVerificationEmail } from "@/lib/email-verification";
import {
  configuredWorkerHeartbeatIntervalMs,
  optionalEnv,
  validateEnv,
} from "@/lib/env";
import {
  acquirePrivateMonitorLease,
  claimPrivateMonitoringNotifications,
  deliverExternalMonitorHeartbeat,
  deliverPrivateMonitoringNotification,
  failPrivateMonitoringPass,
  finishPrivateMonitoringPass,
  heartbeatFailureDue,
  markMonitorPassAlertSent,
  recordMonitorPassFailure,
  recordMonitorPassSuccess,
  recordServiceHeartbeat,
  runDatabaseMonitoringChecks,
  runPublicMonitoringChecks,
  sendMonitorPassFailureNotification,
  startPrivateMonitoringPass,
  type PrivateMonitoringPass,
  type MonitorPassFailureState,
} from "@/lib/private-monitoring";
import {
  configuredPrivateWorkerRehearsalSandbox,
  reconcilePrivateWorkerRehearsals,
} from "@/lib/private-worker-rehearsal";
import {
  runOpenRouterCapMonitoringChecks,
} from "@/lib/openrouter-cap-monitoring";
import { redactSecrets } from "@/lib/redact";
import {
  loadMonitorAlertState,
  persistMonitorAlertState,
} from "@/lib/monitor-alert-state";
import {
  reportOperationalFailure,
  reportOperationalState,
  shutdownServerObservability,
} from "@/lib/server-observability";

const INTERVAL_MS = positiveIntEnv(
  "POSTIL_MONITOR_INTERVAL_MS",
  5 * 60 * 1_000,
);
const BYPASS_ALERT_AFTER_FAILURES = 2;
const owner = `${hostname()}-${process.pid}`;
let shuttingDown = false;
let wakeSleep: (() => void) | undefined;
let monitorFailureState: MonitorPassFailureState = {
  bucket: null,
  failuresInBucket: 0,
  lastAlertBucket: null,
};
let heartbeatFailureReportedAt: number | null = null;

async function main(): Promise<void> {
  validateEnv("monitor");
  configuredPrivateWorkerRehearsalSandbox();
  const alertStatePath = required("POSTIL_MONITOR_ALERT_STATE_PATH");
  const loadedAlertState = await loadMonitorAlertState(alertStatePath);
  monitorFailureState = loadedAlertState.state;
  if (loadedAlertState.status === "invalid") {
    console.error(
      "[monitor] durable alert state is invalid; alert deduplication is failing open",
    );
  }
  const workerHeartbeatIntervalMs = configuredWorkerHeartbeatIntervalMs();
  if (workerHeartbeatIntervalMs === null) {
    throw new Error(
      "WORKER_HEARTBEAT_INTERVAL_MS is required for the private monitor",
    );
  }
  const workerHeartbeatMaxAgeSeconds = Math.max(
    180,
    Math.ceil((workerHeartbeatIntervalMs * 3) / 1_000),
  );
  const publicOrigin = required("POSTIL_PUBLIC_URL");
  const heartbeatUrl = optionalEnv("POSTIL_MONITOR_HEARTBEAT_URL");
  const openRouterManagementKey = optionalEnv("OPENROUTER_MANAGEMENT_API_KEY");
  const openRouterReviewOutageThresholdUsd = optionalEnv(
    "POSTIL_OPENROUTER_REVIEW_OUTAGE_THRESHOLD_USD",
  );
  const openRouterKeyNames = {
    development: optionalEnv("POSTIL_OPENROUTER_DEVELOPMENT_KEY_NAME"),
    production: optionalEnv("POSTIL_OPENROUTER_PRODUCTION_KEY_NAME"),
    emergency: optionalEnv("POSTIL_OPENROUTER_EMERGENCY_KEY_NAME"),
  };
  const recipient = normalizeVerificationEmail(
    required("POSTIL_OPERATOR_ALERT_EMAIL"),
    "POSTIL_OPERATOR_ALERT_EMAIL must be a valid email address.",
  );
  if (!recipient) throw new Error("POSTIL_OPERATOR_ALERT_EMAIL is required");

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  reportOperationalState("monitor", "monitor_started");

  while (!shuttingDown) {
    const startedAt = new Date();
    let pass: PrivateMonitoringPass | null = null;
    try {
      const pool = getPool();
      if (!(await acquirePrivateMonitorLease(pool, owner, startedAt))) {
        await sleepUntilNextPass(INTERVAL_MS);
        continue;
      }
      await recordServiceHeartbeat(pool, "monitor", owner, startedAt);
      const rehearsal = await reconcilePrivateWorkerRehearsals(pool, startedAt);
      if (
        rehearsal.replacementsVerified > 0 ||
        rehearsal.jobsRequeued > 0 ||
        rehearsal.rehearsalsCompleted > 0 ||
        rehearsal.rehearsalsExpired > 0 ||
        rehearsal.rehearsalsFailed > 0
      ) {
        console.log(
          `[monitor] private rehearsal replacement=${rehearsal.replacementsVerified} requeued=${rehearsal.jobsRequeued} completed=${rehearsal.rehearsalsCompleted} expired=${rehearsal.rehearsalsExpired} failed=${rehearsal.rehearsalsFailed}`,
        );
      }
      pass = await startPrivateMonitoringPass(
        pool,
        owner,
        monitoringBucket(startedAt, INTERVAL_MS),
        startedAt,
      );
      if (!pass) {
        await sleepUntilNextPass(INTERVAL_MS);
        continue;
      }

      const [publicChecks, databaseChecks, openRouterChecks] = await Promise.all([
        runPublicMonitoringChecks(publicOrigin),
        runDatabaseMonitoringChecks(pool, {
          workerHeartbeatMaxAgeSeconds,
          externalHeartbeatConfigured: Boolean(heartbeatUrl),
        }),
        runOpenRouterCapMonitoringChecks({
          managementKey: openRouterManagementKey,
          keyNames: openRouterKeyNames,
          reviewOutageThresholdUsd: openRouterReviewOutageThresholdUsd,
        }),
      ]);
      const checks = [...publicChecks, ...databaseChecks, ...openRouterChecks];
      await finishPrivateMonitoringPass(pool, pass, checks, new Date());
      // Failure evidence goes to the process log as well as the database so
      // platform log capture retains it independently of incident state.
      for (const check of checks) {
        if (!check.healthy) {
          console.error(
            `[monitor] check ${check.key} unhealthy (${check.severity}): ${check.detail}`,
          );
        } else if ((check.attemptFailures?.length ?? 0) > 0) {
          console.warn(
            `[monitor] check ${check.key} recovered on attempt ${check.attempts}: ${check.attemptFailures?.[0]}`,
          );
        }
      }
      await recordServiceHeartbeat(pool, "monitor", owner, new Date());
      monitorFailureState = recordMonitorPassSuccess(monitorFailureState);

      const notifications = await claimPrivateMonitoringNotifications(
        pool,
        owner,
      );
      for (const notification of notifications) {
        try {
          await deliverPrivateMonitoringNotification(pool, notification, {
            recipient,
            publicOrigin,
          });
        } catch (error) {
          reportOperationalFailure(
            "monitor",
            "monitor_notification_failed",
            error,
          );
          console.error(
            `[monitor] notification ${notification.incidentKey} failed: ${redactSecrets(error)}`,
          );
        }
      }
      console.log(
        `[monitor] pass ${pass.runId} completed with ${publicChecks.length + databaseChecks.length + openRouterChecks.length} checks and ${notifications.length} notification claim(s)`,
      );
      try {
        await deliverExternalMonitorHeartbeat(pool, {
          url: heartbeatUrl,
          instanceId: owner,
        });
        heartbeatFailureReportedAt = null;
      } catch (error) {
        const now = Date.now();
        if (heartbeatFailureDue(heartbeatFailureReportedAt, now)) {
          heartbeatFailureReportedAt = now;
          reportOperationalFailure(
            "monitor",
            "monitor_heartbeat_delivery_failed",
            error,
          );
        }
        console.error(
          `[monitor] heartbeat delivery failed: ${redactSecrets(error)}`,
        );
      }
    } catch (error) {
      const failure = recordMonitorPassFailure(
        monitorFailureState,
        startedAt,
        BYPASS_ALERT_AFTER_FAILURES,
      );
      monitorFailureState = failure.state;
      reportOperationalFailure("monitor", "monitor_pass_failed", error);
      console.error(`[monitor] pass failed: ${redactSecrets(error)}`);
      if (pass) {
        await failPrivateMonitoringPass(getPool(), pass, error).catch(
          (recordError) => {
            console.error(
              `[monitor] failed to record pass failure: ${redactSecrets(recordError)}`,
            );
          },
        );
      }
      if (
        failure.shouldAlert &&
        monitorFailureState.bucket
      ) {
        await sendMonitorPassFailureNotification({
          recipient,
          publicOrigin,
          bucket: monitorFailureState.bucket,
          failureCount: monitorFailureState.failuresInBucket,
          observedAt: startedAt,
        })
          .then(async () => {
            const sentState = markMonitorPassAlertSent(monitorFailureState);
            monitorFailureState = sentState;
            await persistMonitorAlertState(
              alertStatePath,
              sentState,
              new Date(),
            ).catch((stateError) => {
              console.error(
                `[monitor] durable alert state write failed; restart deduplication is unavailable: ${redactSecrets(stateError)}`,
              );
            });
          })
          .catch((notificationError) => {
            console.error(
              `[monitor] bypass alert failed: ${redactSecrets(notificationError)}`,
            );
          });
      }
    }
    if (!shuttingDown) {
      const elapsed = Date.now() - startedAt.getTime();
      await sleepUntilNextPass(Math.max(1_000, INTERVAL_MS - elapsed));
    }
  }
}

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  wakeSleep?.();
  console.log(`[monitor] received ${signal}; stopping`);
  await Promise.allSettled([closeDb(), shutdownServerObservability("monitor")]);
}

function sleepUntilNextPass(ms: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (wakeSleep === finish) wakeSleep = undefined;
      resolve();
    };
    const timer = setTimeout(finish, ms);
    wakeSleep = finish;
  });
}

function monitoringBucket(now: Date, intervalMs: number): Date {
  return new Date(Math.floor(now.getTime() / intervalMs) * intervalMs);
}

function required(name: string): string {
  const value = optionalEnv(name)?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function positiveIntEnv(name: string, fallback: number): number {
  const raw = optionalEnv(name);
  if (!raw) return fallback;
  const value = Number(raw);
  if (
    !Number.isSafeInteger(value) ||
    value < 30_000 ||
    value > 60 * 60 * 1_000
  ) {
    throw new Error(`${name} must be between 30000 and 3600000 milliseconds`);
  }
  return value;
}

main().catch(async (error) => {
  reportOperationalFailure("monitor", "monitor_boot_failed", error);
  console.error(redactSecrets(error));
  await shutdownServerObservability("monitor");
  process.exit(1);
});
