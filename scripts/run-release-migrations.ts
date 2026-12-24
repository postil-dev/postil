import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";

import { readMigrationFiles } from "drizzle-orm/migrator";
import { Pool } from "pg";

import {
  COMPATIBLE_MANAGED_RELEASE_PROTOCOL,
  applyReviewedDiagnosticArchiveMigration,
  applyReviewedFeedbackControlMigration,
  applyReviewedIlertCanaryAlertKeyMigration,
  applyReviewedJobAttemptReceiptsMigration,
  applyReviewedJobMetricsIndexesMigration,
  applyReviewedFeedbackPollIndexMigration,
  applyReviewedPendingWebhookIndexMigration,
  applyReviewedOrganizationResidencyMigration,
  applyReviewedMonitoringDeliveryMigration,
  type ManagedReleaseMigrationIdentity,
  prepareCompatibleManagedRelease,
  restoreAllManagedReleasePreparations,
  verifyCompatibleManagedRelease,
} from "@/lib/release-job-rollout";
import { resolveDirectDatabaseUrl } from "./resolve-direct-database-url";

type Environment = Record<string, string | undefined>;
type MigrationProcess = {
  exited: Promise<number>;
  kill?: (signal?: number | NodeJS.Signals) => unknown;
};
type SpawnReleaseDatabaseCommand = (
  command: readonly string[],
  environment: Environment,
) => MigrationProcess;
type PrepareAndVerifyCompatibleRelease = (
  environment: Environment,
) => Promise<void>;
type PrepareCompatibleRelease = (
  environment: Environment,
) => Promise<boolean>;

class ReleaseCommandStateUncertainError extends Error {
  override name = "ReleaseCommandStateUncertainError";
}

export function releaseMigrationEnvironment(environment: Environment): Environment {
  const { POSTIL_DIRECT_DATABASE_URL: directDatabaseUrl, ...migrationEnvironment } = environment;
  return {
    ...migrationEnvironment,
    DATABASE_URL: resolveDirectDatabaseUrl({
      databaseUrl: environment.DATABASE_URL ?? "",
      directDatabaseUrl,
    }),
  };
}

export async function runReleaseMigrations(
  environment: Environment = process.env,
  spawnCommand: SpawnReleaseDatabaseCommand = defaultSpawnReleaseDatabaseCommand,
  prepareAndVerifyCompatibleRelease: PrepareAndVerifyCompatibleRelease = defaultPrepareAndVerifyCompatibleRelease,
  prepareCompatibleRelease: PrepareCompatibleRelease = defaultPrepareCompatibleRelease,
  signal?: AbortSignal,
): Promise<void> {
  const databaseEnvironment = releaseMigrationEnvironment(environment);
  const managedRelease = databaseEnvironment.POSTIL_MANAGED_RELEASE;
  if (managedRelease !== undefined && managedRelease !== "0" && managedRelease !== "1") {
    throw new Error("POSTIL_MANAGED_RELEASE must be 0 or 1");
  }
  const releaseSha = databaseEnvironment.POSTIL_RELEASE_SHA;
  if (managedRelease !== "1") {
    await runUnmanagedReleaseMigrations(
      databaseEnvironment,
      spawnCommand,
      signal,
    );
    return;
  }
  if (!releaseSha) {
    throw new Error("managed release requires a non-empty POSTIL_RELEASE_SHA");
  }

  requireCompatibleReleaseProtocol(databaseEnvironment);
  await prepareAndVerifyCompatibleRelease(databaseEnvironment);
  await runReleaseDatabaseCommand(
    ["bun", "run", "hosted:verify-provider"],
    "hosted provider preflight",
    databaseEnvironment,
    spawnCommand,
    signal,
  );
  // The reviewed migrations above are additive. Their lookup index is
  // built concurrently here, before preparation, so a failed or blocked build
  // stops the release while the running fleet is unchanged.
  await runReleaseDatabaseCommand(
    ["bun", "run", "operational:indexes", "--managed-release"],
    "release managed operational indexes",
    databaseEnvironment,
    spawnCommand,
    signal,
  );
  await prepareCompatibleRelease(databaseEnvironment);
}

async function runUnmanagedReleaseMigrations(
  environment: Environment,
  spawnCommand: SpawnReleaseDatabaseCommand,
  signal?: AbortSignal,
): Promise<void> {
  for (const [command, label] of [
    [["bun", "run", "db:migrate"], "release database migration"],
    [["bun", "run", "operational:indexes"], "release operational indexes"],
    [["bun", "run", "notifications:quiesce"], "release notification quiescence"],
  ] as const) {
    await runReleaseDatabaseCommand(
      command,
      label,
      environment,
      spawnCommand,
      signal,
    );
  }
}

function requireCompatibleReleaseProtocol(environment: Environment): string {
  const protocol = environment.POSTIL_RELEASE_PROTOCOL;
  if (protocol !== COMPATIBLE_MANAGED_RELEASE_PROTOCOL) {
    throw new Error(
      `POSTIL_RELEASE_PROTOCOL must be ${COMPATIBLE_MANAGED_RELEASE_PROTOCOL}`,
    );
  }
  return protocol;
}

function compatibleSourceReleaseSha(environment: Environment): string {
  const releaseSha = environment.POSTIL_COMPATIBLE_SOURCE_RELEASE_SHA;
  if (!releaseSha) {
    throw new Error(
      "POSTIL_COMPATIBLE_SOURCE_RELEASE_SHA must identify the verified live fleet",
    );
  }
  return releaseSha;
}

export function checkedInReleaseMigrations(): ManagedReleaseMigrationIdentity[] {
  return readMigrationFiles({
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
  }).map(({ folderMillis, hash }) => ({ folderMillis, hash }));
}

async function defaultPrepareAndVerifyCompatibleRelease(
  inputEnvironment: Environment,
): Promise<void> {
  const environment = releaseMigrationEnvironment(inputEnvironment);
  const pool = new Pool({ connectionString: environment.DATABASE_URL });
  try {
    await prepareReviewedAdditiveMigration(environment, false, pool);
    await verifyCompatibleManagedRelease(
      pool,
      compatibleSourceReleaseSha(environment),
      environment.POSTIL_RELEASE_SHA!,
      requireCompatibleReleaseProtocol(environment),
      checkedInReleaseMigrations(),
    );
    const feedbackControl = await pool.query<{ id: number; mode: string }>(
      "SELECT id, mode FROM review_feedback_control",
    );
    if (feedbackControl.rows.length !== 1 || feedbackControl.rows[0]?.id !== 1 ||
        !["disabled", "enabled", "inherit"].includes(feedbackControl.rows[0].mode)) {
      throw new Error("release feedback control singleton or mode is invalid");
    }
  } finally {
    await pool.end();
  }
}

/** Return whether the reviewed migration is pending; dry-run does not apply it. */
export async function prepareReviewedAdditiveMigration(
  environment: Environment = process.env,
  dryRun = true,
  existingPool?: Pool,
): Promise<boolean> {
  const databaseEnvironment = releaseMigrationEnvironment(environment);
  if (databaseEnvironment.POSTIL_MANAGED_RELEASE !== "1") {
    throw new Error("reviewed additive preparation requires a managed release");
  }
  const pool = existingPool ?? new Pool({ connectionString: databaseEnvironment.DATABASE_URL });
  try {
    const sourceReleaseSha = compatibleSourceReleaseSha(databaseEnvironment);
    const releaseSha = databaseEnvironment.POSTIL_RELEASE_SHA ?? "";
    const protocol = requireCompatibleReleaseProtocol(databaseEnvironment);
    const migrations = checkedInReleaseMigrations();
    // The reviewed migrations occupy the journal tail in application order.
    const reviewed = [
      { apply: applyReviewedMonitoringDeliveryMigration, file: "0062_monitor_delivery_receipt.sql" },
      { apply: applyReviewedFeedbackControlMigration, file: "0063_review_feedback_control.sql" },
      { apply: applyReviewedDiagnosticArchiveMigration, file: "0064_scoped_diagnostic_archive.sql" },
      { apply: applyReviewedIlertCanaryAlertKeyMigration, file: "0065_ilert_canary_alert_key.sql" },
      { apply: applyReviewedJobAttemptReceiptsMigration, file: "0066_job_attempt_receipts.sql" },
      { apply: applyReviewedOrganizationResidencyMigration, file: "0067_organization_data_residency.sql" },
      { apply: applyReviewedJobMetricsIndexesMigration, file: "0068_job_metrics_operational_indexes.sql" },
      { apply: applyReviewedFeedbackPollIndexMigration, file: "0069_review_feedback_poll_index.sql" },
      { apply: applyReviewedPendingWebhookIndexMigration, file: "0070_pending_webhook_index.sql" },
    ].map((step, index, steps) => {
      const through = migrations.slice(0, migrations.length - (steps.length - 1 - index));
      return { ...step, through, identity: through.at(-1) };
    });
    if (migrations.length < reviewed.length || reviewed.some((step) => !step.identity)) {
      throw new Error("reviewed release migration identities are missing");
    }
    const journal = await pool.query<{ created_at: string }>(
      "SELECT created_at::text FROM drizzle.__drizzle_migrations WHERE created_at = ANY($1::bigint[])",
      [reviewed.map((step) => step.identity!.folderMillis)],
    );
    const journaled = new Set(journal.rows.map((row) => row.created_at));
    const applied = reviewed.map((step) => journaled.has(String(step.identity!.folderMillis)));
    const latestApplied = applied.lastIndexOf(true);
    if (applied[1] && !applied[0]) {
      throw new Error("reviewed feedback control migration is missing its monitoring predecessor");
    }
    if (applied[2] && !applied[1]) {
      throw new Error("reviewed diagnostic archive migration is missing its feedback control predecessor");
    }
    if (applied[3] && !applied[2]) {
      throw new Error("reviewed alert key migration is missing its diagnostic archive predecessor");
    }
    if (applied[4] && !applied[3]) {
      throw new Error("reviewed attempt receipts migration is missing its alert key predecessor");
    }
    if (applied[5] && !applied[4]) {
      throw new Error("reviewed residency migration is missing its attempt receipts predecessor");
    }
    if (applied[6] && !applied[5]) {
      throw new Error("reviewed job metrics indexes migration is missing its residency predecessor");
    }
    if (applied[7] && !applied[6]) {
      throw new Error("reviewed feedback poll index migration is missing its job metrics predecessor");
    }
    if (applied[8] && !applied[7]) {
      throw new Error("reviewed pending webhook index migration is missing its feedback poll predecessor");
    }
    // Journaled steps are complete. Only later steps apply in order, so a
    // retry never presents an already recorded migration to its predecessor.
    let pending = false;
    for (const step of reviewed.slice(latestApplied + 1)) {
      const stepPending = await step.apply(
        pool,
        sourceReleaseSha,
        releaseSha,
        protocol,
        step.through,
        await readFile(new URL(`../drizzle/${step.file}`, import.meta.url), "utf8"),
        { dryRun },
      );
      if (dryRun && stepPending) return true;
      pending ||= stepPending;
    }
    return pending;
  } finally {
    if (!existingPool) await pool.end();
  }
}

async function defaultPrepareCompatibleRelease(
  environment: Environment,
): Promise<boolean> {
  const pool = new Pool({ connectionString: environment.DATABASE_URL });
  try {
    return await prepareCompatibleManagedRelease(
      pool,
      compatibleSourceReleaseSha(environment),
      environment.POSTIL_RELEASE_SHA!,
      requireCompatibleReleaseProtocol(environment),
      checkedInReleaseMigrations(),
    );
  } finally {
    await pool.end();
  }
}

async function releaseSchemaState(pool: Pool): Promise<{
  hostedReady: boolean;
  publicationLifecycleReady: boolean;
}> {
  const result = await pool.query<{
    hostedReady: boolean;
    publicationLifecycleReady: boolean;
  }>(
    `SELECT
       to_regclass('public.deployment_capabilities') IS NOT NULL AS "hostedReady",
       to_regclass('public.deployment_capabilities') IS NOT NULL
         AND to_regclass('public.jobs') IS NOT NULL
         AND EXISTS (
           SELECT 1
             FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'reviews'
              AND column_name = 'publication_lifecycle_required_at'
         ) AS "publicationLifecycleReady"`,
  );
  return result.rows[0] ?? {
    hostedReady: false,
    publicationLifecycleReady: false,
  };
}

export async function compensateReleasePreparation(
  environment: Environment = process.env,
): Promise<boolean> {
  const releaseSha = environment.POSTIL_RELEASE_SHA?.trim();
  if (!releaseSha) {
    throw new Error("POSTIL_RELEASE_SHA is required for release compensation");
  }
  const databaseEnvironment = releaseMigrationEnvironment(environment);
  const pool = new Pool({ connectionString: databaseEnvironment.DATABASE_URL });
  try {
    const schema = await releaseSchemaState(pool);
    if (!schema.hostedReady) return false;
    return (await restoreAllManagedReleasePreparations(pool)) > 0;
  } finally {
    await pool.end();
  }
}

export async function releasePreparationCleared(
  environment: Environment = process.env,
): Promise<boolean> {
  const databaseEnvironment = releaseMigrationEnvironment(environment);
  const pool = new Pool({ connectionString: databaseEnvironment.DATABASE_URL });
  try {
    const schema = await releaseSchemaState(pool);
    if (!schema.publicationLifecycleReady) return false;
    const state = await pool.query<{ ready: boolean }>(
      `SELECT
         NOT EXISTS (
           SELECT 1 FROM deployment_capabilities WHERE name LIKE $1
         )
         AND EXISTS (
           SELECT 1 FROM deployment_capabilities WHERE name = $2
         )
         AND EXISTS (
           SELECT 1 FROM deployment_capabilities WHERE name = $3
         ) AS ready`,
      [
        "managed-release-preparation:%",
        "publication-lifecycle-fleet-active",
        "hosted-inference-fleet-active",
      ],
    );
    return state.rows[0]?.ready === true;
  } finally {
    await pool.end();
  }
}

export async function pendingReleasePreparationTargets(
  environment: Environment = process.env,
): Promise<string[]> {
  const databaseEnvironment = releaseMigrationEnvironment(environment);
  const pool = new Pool({ connectionString: databaseEnvironment.DATABASE_URL });
  try {
    const schema = await releaseSchemaState(pool);
    if (!schema.hostedReady) return [];
    const roots = await pool.query<{ name: string }>(
      `SELECT name
         FROM deployment_capabilities
        WHERE name LIKE $1
          AND name LIKE '%:root'
        ORDER BY activated_at DESC, name DESC`,
      ["managed-release-preparation:%"],
    );
    const targets: string[] = [];
    const seen = new Set<string>();
    for (const row of roots.rows) {
      const match = row.name.match(
        /^managed-release-preparation:([0-9a-f]{7,40}):[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:root$/,
      );
      if (!match) {
        throw new Error("managed release preparation journal is malformed");
      }
      const releaseSha = match[1]!;
      if (!seen.has(releaseSha)) {
        seen.add(releaseSha);
        targets.push(releaseSha);
      }
    }
    return targets;
  } finally {
    await pool.end();
  }
}

async function runReleaseDatabaseCommand(
  command: readonly string[],
  label: string,
  environment: Environment,
  spawnCommand: SpawnReleaseDatabaseCommand,
  signal?: AbortSignal,
): Promise<void> {
  let process: MigrationProcess;
  try {
    process = spawnCommand(command, environment);
  } catch (cause) {
    throw new Error(`${label} could not start`, { cause });
  }

  let exitCode: number;
  let abortHandler: (() => void) | undefined;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  let interrupted = false;
  try {
    abortHandler = () => {
      if (interrupted) return;
      interrupted = true;
      process.kill?.("SIGTERM");
      forceKillTimer = setTimeout(() => process.kill?.("SIGKILL"), 10_000);
    };
    if (signal?.aborted) abortHandler();
    else signal?.addEventListener("abort", abortHandler, { once: true });
    exitCode = await process.exited;
  } catch (cause) {
    throw new ReleaseCommandStateUncertainError(
      `${label} termination could not be observed`,
      { cause },
    );
  } finally {
    if (forceKillTimer) clearTimeout(forceKillTimer);
    if (abortHandler) signal?.removeEventListener("abort", abortHandler);
  }
  if (interrupted) throw new Error(`${label} interrupted`);
  if (exitCode !== 0) {
    throw new Error(`${label} failed with status ${exitCode}`);
  }
}

function defaultSpawnReleaseDatabaseCommand(
  command: readonly string[],
  environment: Environment,
): MigrationProcess {
  return Bun.spawn([...command], {
    env: environment,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
}

if (import.meta.main) {
  if (process.argv[2] === "--inspect-additive") {
    const pending = await prepareReviewedAdditiveMigration();
    console.log(`reviewed additive migration: ${pending ? "pending and compatible" : "already applied"}`);
    process.exit(0);
  }
  if (process.argv[2] === "--compensate") {
    const restored = await compensateReleasePreparation();
    console.log(
      `release preparation compensation: ${restored ? "restored" : "not pending"}`,
    );
    process.exit(0);
  }
  if (process.argv[2] === "--verify-clear") {
    if (!(await releasePreparationCleared())) {
      throw new Error("release preparation remains pending or fleet capabilities are dark");
    }
    console.log("release preparation state is clear and active");
    process.exit(0);
  }
  if (process.argv[2] === "--pending-releases") {
    const targets = await pendingReleasePreparationTargets();
    if (targets.length > 0) process.stdout.write(`${targets.join("\n")}\n`);
    process.exit(0);
  }
  const controller = new AbortController();
  const interrupt = (signal: NodeJS.Signals) => {
    controller.abort(new Error(`release database preparation received ${signal}`));
  };
  const onInterrupt = () => interrupt("SIGINT");
  const onTerminate = () => interrupt("SIGTERM");
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);
  try {
    await runReleaseMigrations(
      process.env,
      defaultSpawnReleaseDatabaseCommand,
      defaultPrepareAndVerifyCompatibleRelease,
      defaultPrepareCompatibleRelease,
      controller.signal,
    );
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  }
}
