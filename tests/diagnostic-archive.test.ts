import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Pool, QueryConfig } from "pg";
import { createEphemeralDatabase, type EphemeralDatabase } from "./ephemeral-database";
import { closeDb, getPool } from "@/lib/db";
import { enqueueReviewJobOnce } from "@/lib/queue";
import { captureDiagnostic, captureDiagnosticBestEffort, diagnosticMetadata, enableDiagnosticConsent,
  expireDiagnostics, readDiagnosticPage, revokeDiagnosticConsent, diagnosticGeneration,
  backfillDiagnosticPage, captureThreadRepliesBestEffort, recordDiagnosticFailure } from "@/lib/diagnostic-archive";

let database: EphemeralDatabase;
let pool: Pool;
let firstOrg: number;
let secondOrg: number;
let reviewId: number;
let reviewPublicId: string;
let repositoryId: number;
let installationId: number;
const githubOrg = 910001;
const githubRepo = 920001;
const identity = () => ({ organizationId: firstOrg, githubRepositoryId: githubRepo, reviewId, reviewPublicId });

const describeDb = process.env.POSTIL_TEST_DATABASE_URL ? describe : describe.skip;

describeDb("scoped diagnostic archive", () => {
beforeAll(async () => {
  database = await createEphemeralDatabase("diagnostic_archive");
  process.env.DATABASE_URL = database.url;
  pool = database.pool;
  const orgs = await pool.query<{ id: string }>(
    `INSERT INTO organizations (slug,name,github_org_id) VALUES
       ('fictional-review-org','Fictional Review', $1),('unconsented','Other', $2) RETURNING id`,
    [githubOrg, githubOrg + 1],
  );
  firstOrg = Number(orgs.rows[0]!.id);
  secondOrg = Number(orgs.rows[1]!.id);
  const installation = await pool.query<{ id: string }>(
    `INSERT INTO installations (github_installation_id,org_id,account_type,account_login)
     VALUES (900001,$1,'Organization','fictional-review-org') RETURNING id`, [firstOrg],
  );
  installationId = Number(installation.rows[0]!.id);
  await pool.query(
    `INSERT INTO repositories (installation_id,github_repo_id,full_name,private,enabled)
     VALUES ($1,$2,'fictional-review-org/sample',false,true) RETURNING id`, [installation.rows[0]!.id, githubRepo],
  );
  const repo = await pool.query<{ id: string }>(`SELECT id FROM repositories WHERE github_repo_id=$1`, [githubRepo]);
  repositoryId = Number(repo.rows[0]!.id);
  const review = await pool.query<{ id: string; public_id: string }>(
    `INSERT INTO reviews (repository_id,source_org_id,source_github_repo_id,pr_number,head_sha,base_sha)
     VALUES ($1,$2,$3,1,'head','base') RETURNING id,public_id`,
    [repo.rows[0]!.id, firstOrg, githubRepo],
  );
  reviewId = Number(review.rows[0]!.id);
  reviewPublicId = review.rows[0]!.public_id;
  process.env.POSTIL_SEALING_KEY ??= "00".repeat(32);
}, 60_000);
afterAll(async () => { await closeDb(); if (database) await database.drop(); });

  test("live reply capture can share the historical archive consent lock", async () => {
    const archiveOrganization = await pool.query<{ id: string }>(
      "INSERT INTO organizations (slug,name,github_org_id) VALUES ('concurrent-archive','Concurrent Archive',$1) RETURNING id",
      [githubOrg + 2],
    );
    const organizationId = Number(archiveOrganization.rows[0]!.id);
    const archiveInstallation = await pool.query<{ id: string }>(
      "INSERT INTO installations (github_installation_id,org_id,account_type,account_login) VALUES (900003,$1,'Organization','concurrent-archive') RETURNING id",
      [organizationId],
    );
    const githubRepositoryId = githubRepo + 2;
    await pool.query(
      "INSERT INTO repositories (installation_id,github_repo_id,full_name,private,enabled) VALUES ($1,$2,'concurrent-archive/sample',false,true)",
      [archiveInstallation.rows[0]!.id, githubRepositoryId],
    );
    expect(await enableDiagnosticConsent("concurrent-archive", githubOrg + 2, pool)).toBe(true);

    const backfill = await pool.connect();
    try {
      await backfill.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await backfill.query("SELECT organization_id FROM diagnostic_archive_consents WHERE organization_id=$1 FOR SHARE",
        [organizationId]);
      const replies = Array.from({ length: 6 }, (_, number) => captureDiagnosticBestEffort(
        { organizationId, githubRepositoryId }, "thread_reply", `concurrent-reply-${number}`, { body: "example reply" },
      ));
      await Promise.all(replies);
      const result = await pool.query(
        `SELECT (SELECT count(*)::int FROM diagnostic_archive_artifacts WHERE organization_id=$1) AS captured,
          (SELECT count(*)::int FROM diagnostic_archive_failures WHERE organization_id=$1) AS failed,
          (SELECT count(*)::int FROM diagnostic_archive_failures
            WHERE organization_id=$1 AND failure_code='capture_failed') AS checkout_or_unknown`,
        [organizationId],
      );
      expect(result.rows[0]).toEqual({ captured: 6, failed: 0, checkout_or_unknown: 0 });
      const duplicate = () => captureDiagnostic(
        { organizationId, githubRepositoryId }, "thread_reply", "concurrent-duplicate", { body: "example reply" }, pool,
      );
      expect((await Promise.all([duplicate(), duplicate()])).sort()).toEqual([false, true]);

      const sizes: number[] = [];
      const observedPool = {
        query: async (query: QueryConfig) => {
          if (query.text.includes("INSERT INTO diagnostic_archive_artifacts")) sizes.push(query.values![5].length);
          return pool.query(query);
        },
      } as Pick<Pool, "query">;
      const threadReplies = Array.from({ length: 35 }, (_, index) => ({ commentId: index + 1, body: "example reply" }));
      await captureThreadRepliesBestEffort({ organizationId, githubRepositoryId }, threadReplies, observedPool);
      await captureThreadRepliesBestEffort({ organizationId, githubRepositoryId }, threadReplies, observedPool);
      expect(sizes).toEqual([32, 3, 32, 3]);
      const batch = await pool.query(`SELECT count(*)::int AS n FROM diagnostic_archive_artifacts
        WHERE organization_id=$1 AND kind='thread_reply' AND sequence LIKE 'github:%'
          AND generation=1 AND expires_at-captured_at=interval '90 days'`, [organizationId]);
      expect(batch.rows[0]!.n).toBe(35);
    } finally {
      await backfill.query("ROLLBACK");
      backfill.release();
    }
  });

  test("consent, tenant fence, all classes, redaction, and 90-day expiry", async () => {
    expect(await captureDiagnostic(identity(), "review_input", "before", { code: "example" }, pool)).toBe(false);
    expect(await enableDiagnosticConsent("fictional-review-org", githubOrg, pool)).toBe(true);
    expect(await enableDiagnosticConsent("fictional-review-org", githubOrg + 8, pool)).toBe(false);
    await pool.query("UPDATE installations SET account_type='User' WHERE id=$1", [installationId]);
    expect(await enableDiagnosticConsent("fictional-review-org", githubOrg, pool)).toBe(true);
    await pool.query("UPDATE installations SET account_type='Organization' WHERE id=$1", [installationId]);
    expect(await captureDiagnostic({ ...identity(), reviewId: reviewId + 100 }, "review_input", "foreign-review", "x", pool)).toBe(false);
    expect(await captureDiagnostic({ ...identity(), reviewPublicId: "00000000-0000-0000-0000-000000000001" }, "review_input", "foreign-public", "x", pool)).toBe(false);
    const oldGeneration = await diagnosticGeneration(firstOrg, pool);
    expect(oldGeneration).toBe(1);
    const archiveLocker = await pool.connect();
    try {
      await archiveLocker.query("BEGIN");
      await archiveLocker.query("UPDATE diagnostic_archive_consents SET changed_at=changed_at WHERE organization_id=$1", [firstOrg]);
      const started = Date.now();
      await expect(captureDiagnostic(identity(), "provider_request", "locked", { text: "example" }))
        .rejects.toMatchObject({ code: "55P03" });
      expect(Date.now() - started).toBeLessThan(1500);
      expect((await getPool().query("SELECT 1 AS ready")).rows[0].ready).toBe(1);
      await captureDiagnosticBestEffort({ organizationId: firstOrg, githubRepositoryId: githubRepo },
        "thread_reply", "locked-reply", { body: "example reply" });
      const failures = await pool.query(
        `SELECT kind, failure_code FROM diagnostic_archive_failures WHERE organization_id=$1`, [firstOrg]);
      expect(failures.rows).toEqual([{ kind: "thread_reply", failure_code: "database_lock_unavailable" }]);
      const blocked = await pool.query<{ count: string }>(
        `SELECT count(*) FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%diagnostic_archive_artifacts%'`);
      expect(Number(blocked.rows[0]!.count)).toBe(0);
    } finally {
      await archiveLocker.query("ROLLBACK");
      archiveLocker.release();
    }
    await recordDiagnosticFailure(identity(), "review_outcome", Object.assign(new Error("example"), { code: "57014" }), pool);
    await recordDiagnosticFailure(identity(), "review_log", new Error("example"), pool);
    await recordDiagnosticFailure(identity(), "thread_reply", new Error("timeout exceeded when trying to connect"), pool, 2);
    const terminalFailures = await pool.query(
      `SELECT kind, failure_code FROM diagnostic_archive_failures WHERE review_id=$1 ORDER BY id`, [reviewId]);
    expect(terminalFailures.rows).toEqual([
      { kind: "review_outcome", failure_code: "database_query_canceled" },
      { kind: "review_log", failure_code: "capture_failed" },
      { kind: "thread_reply", failure_code: "database_pool_checkout_timeout" },
      { kind: "thread_reply", failure_code: "database_pool_checkout_timeout" },
    ]);
    expect(await captureDiagnostic({ ...identity(), organizationId: secondOrg }, "provider_request", "wrong", "x", pool)).toBe(false);
    expect(await captureDiagnostic({ ...identity(), githubRepositoryId: githubRepo + 1 }, "provider_request", "wrong", "x", pool)).toBe(false);
    const kinds = ["review_input", "provider_request", "provider_response", "provider_error",
      "partial_output", "review_outcome", "thread_reply"] as const;
    for (const kind of kinds) {
      expect(await captureDiagnostic(identity(), kind, kind,
        { body: `safe ${[192, 0, 2, 1].join(".")} ${String.fromCharCode(58, 58, 49)}`,
          authorization: "Bearer placeholder-secret", nested: { clientIp: "hidden" } }, pool)).toBe(true);
    }
    const page = await readDiagnosticPage(firstOrg, 0, 32, pool);
    expect(page.map((row) => row.kind).sort()).toEqual([...kinds].sort());
    expect(JSON.stringify(page)).not.toContain("authorization");
    expect(JSON.stringify(page)).not.toContain("clientIp");
    expect(JSON.stringify(page)).not.toContain([192, 0, 2, 1].join("."));
    expect(JSON.stringify(page)).not.toContain(String.fromCharCode(58, 58, 49));
    expect(await readDiagnosticPage(secondOrg, 0, 32, pool)).toEqual([]);
    await pool.query(`UPDATE organizations SET github_org_id=$1 WHERE id=$2`, [githubOrg + 9, firstOrg]);
    expect(await readDiagnosticPage(firstOrg, 0, 32, pool)).toEqual([]);
    expect(await diagnosticMetadata(firstOrg, pool)).toBeNull();
    await pool.query(`UPDATE organizations SET github_org_id=$1 WHERE id=$2`, [githubOrg, firstOrg]);
    expect(await revokeDiagnosticConsent(firstOrg, githubOrg, pool)).toBe(true);
    expect(await captureDiagnostic({ ...identity(), generation: oldGeneration! }, "review_input", "revoked", "x", pool)).toBe(false);
    expect(await enableDiagnosticConsent("fictional-review-org", githubOrg, pool)).toBe(true);
    expect(await captureDiagnostic({ ...identity(), generation: oldGeneration! }, "review_input", "stale", "x", pool)).toBe(false);
    expect(await captureDiagnostic({ ...identity(), generation: await diagnosticGeneration(firstOrg, pool) ?? undefined }, "review_input", "fresh", "x", pool)).toBe(true);
    const epochBeforeRace = await diagnosticGeneration(firstOrg, pool);
    const locker = await pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query(`UPDATE diagnostic_archive_consents SET enabled=false,generation=generation+1
        WHERE organization_id=$1`, [firstOrg]);
      const racingCapture = captureDiagnostic({ ...identity(), generation: epochBeforeRace! },
        "provider_response", "racing", "old content", pool);
      await new Promise((resolve) => setTimeout(resolve, 30));
      await locker.query("COMMIT");
      expect(await racingCapture).toBe(false);
    } finally {
      locker.release();
    }
    expect(await enableDiagnosticConsent("fictional-review-org", githubOrg, pool)).toBe(true);
    expect(await captureDiagnostic({ ...identity(), generation: epochBeforeRace! },
      "provider_response", "late-old", "old content", pool)).toBe(false);
    const metadata = await diagnosticMetadata(firstOrg, pool);
    expect(metadata.artifact_count).toBe(0);
    const expiry = await pool.query<{ days: string }>(
      `SELECT extract(epoch from (expires_at-captured_at))/86400 AS days
       FROM diagnostic_archive_artifacts WHERE organization_id=$1 LIMIT 1`, [firstOrg],
    );
    expect(Number(expiry.rows[0]!.days)).toBeCloseTo(90, 2);
    await pool.query(`UPDATE reviews SET status='completed',finished_at=now()-interval '1 day',
      envelope='{"version":1}'::jsonb WHERE id=$1`, [reviewId]);
    await pool.query(`INSERT INTO review_logs (review_id,seq,line,at)
      VALUES ($1,1,'bounded test evidence',now()-interval '1 day')`, [reviewId]);
    await pool.query(`INSERT INTO jobs (kind,payload,status,created_at)
      VALUES ('review-feedback',$1,'done',now()-interval '1 day')`,
      [JSON.stringify({ sourceOrgId: firstOrg, githubRepoId: githubRepo,
        reviewFeedback: { threads: [{ comments: [{ body: "example reply" }] }] } })]);
    await pool.query("UPDATE review_feedback_control SET mode='enabled' WHERE id=1");
    const ordinary = { installationId: 900001, sourceInstallationId: installationId,
      sourceOrgId: firstOrg, githubRepoId: githubRepo, repoFullName: "fictional-review-org/sample",
      prNumber: 3, headSha: "a".repeat(40), baseSha: "b".repeat(40) };
    const ordinaryJobId = await enqueueReviewJobOnce(pool, ordinary);
    await pool.query("UPDATE jobs SET status='running',locked_by='archive-test',locked_at=now() WHERE id=$1", [ordinaryJobId]);
    const feedback = { version: 1 as const, repository: ordinary.repoFullName,
      prNumber: ordinary.prNumber, headSha: ordinary.headSha,
      threads: [{ findingId: "example", rootCommentId: 101, resolved: false,
        comments: [{ commentId: 102, author: { id: 51, login: "maintainer" },
          body: "later reply", updatedAt: "2026-09-01T12:00:00Z" }] }] };
    expect(await enqueueReviewJobOnce(pool, { ...ordinary, reviewFeedback: feedback })).toBe(ordinaryJobId);
    const active = (await pool.query("SELECT kind,status,payload FROM jobs WHERE id=$1", [ordinaryJobId])).rows[0];
    expect(active.kind).toBe("review");
    expect(active.status).toBe("running");
    expect(active.payload._postilCoalescedReviewPayload.reviewFeedback.threads[0].comments[0].body)
      .toBe("later reply");
    const oldReview = await pool.query<{ id: string }>(`INSERT INTO reviews
      (repository_id,source_org_id,source_github_repo_id,pr_number,head_sha,base_sha,status,finished_at)
      VALUES ($1,$2,$3,2,'old-head','old-base','failed',now()-interval '100 days') RETURNING id`,
      [repositoryId, firstOrg, githubRepo]);
    await pool.query(`INSERT INTO review_logs (review_id,seq,line,at)
      VALUES ($1,1,'old evidence',now()-interval '100 days')`, [oldReview.rows[0]!.id]);
    await pool.query(`INSERT INTO jobs (kind,payload,status,created_at)
      VALUES ('review-feedback',$1,'done',now()-interval '100 days')`,
      [JSON.stringify({ sourceOrgId: firstOrg, githubRepoId: githubRepo,
        reviewFeedback: { threads: [{ comments: [{ body: "old reply" }] }] } })]);
    for (const source of ["reviews", "logs", "feedback_jobs"] as const) {
      const batch = await backfillDiagnosticPage(firstOrg, githubOrg, source, 0, 32, pool);
      expect(batch.scanned).toBe(source === "feedback_jobs" ? 2 : 1);
      expect(batch.captured).toBe(source === "feedback_jobs" ? 2 : 1);
      expect((await backfillDiagnosticPage(firstOrg, githubOrg, source, 0, 32, pool)).captured).toBe(0);
    }
    // A page of valid large log lines must never arrive as one pg result.
    const largeLine = "e".repeat(128 * 1024);
    const logs = await pool.query<{ id: string }>(`INSERT INTO review_logs (review_id,seq,line,at)
      SELECT $1,100+n,$2,now()-interval '1 day' FROM generate_series(1,33) n
      RETURNING id`, [reviewId, largeLine]);
    const returnedBytes: number[] = [];
    const boundedPool = { query: async (config: string | QueryConfig, values?: unknown[]) => {
      const result = typeof config === "string"
        ? await pool.query<{ content: Buffer }>(config, values)
        : await pool.query<{ content: Buffer }>(config);
      if (typeof config !== "string" && config.text.includes("substring(convert_to"))
        returnedBytes.push(result.rows.reduce((total, row) => total + row.content.length, 0));
      return result;
    } } as Pick<Pool, "query">;
    const firstPage = await backfillDiagnosticPage(firstOrg, githubOrg, "logs", Number(logs.rows[0]!.id) - 1, 32, boundedPool);
    expect(firstPage.scanned).toBe(32);
    expect(firstPage.captured).toBe(32);
    const finalPage = await backfillDiagnosticPage(firstOrg, githubOrg, "logs", firstPage.nextCursor, 32, boundedPool);
    expect(finalPage.scanned).toBe(1);
    expect(finalPage.captured).toBe(1);
    expect(returnedBytes.length).toBe(34); // includes the empty final fetch
    expect(Math.max(...returnedBytes)).toBeLessThan(129 * 1024);
    expect((await backfillDiagnosticPage(firstOrg, githubOrg, "logs", Number(logs.rows[0]!.id) - 1, 32, pool)).captured).toBe(0);
    const oversized = await pool.query<{ id: string }>(`INSERT INTO review_logs (review_id,seq,line,at)
      VALUES ($1,999,$2,now()-interval '1 day') RETURNING id`, [reviewId, "x".repeat(16 * 1024 * 1024)]);
    await expect(backfillDiagnosticPage(firstOrg, githubOrg, "logs", finalPage.nextCursor, 32, pool))
      .rejects.toThrow(`diagnostic backfill source logs:${oversized.rows[0]!.id} exceeds artifact limit`);
    expect((await pool.query(`SELECT count(*)::int AS count FROM diagnostic_archive_artifacts
      WHERE sequence=$1`, [`backfill:logs:${oversized.rows[0]!.id}`])).rows[0]!.count).toBe(0);
    await pool.query(`CREATE TABLE diagnostic_backfill_test_receipt AS
      SELECT $1::int AS first_page_scanned,$2::int AS second_page_scanned,
        $3::int AS largest_returned_bytes,$4::int AS oversized_source_id,
        (SELECT sum(octet_length(line))::int FROM review_logs
          WHERE id >= $5 AND id < $5 + 32) AS prior_page_line_bytes,
        count(*) FILTER (WHERE sequence LIKE 'backfill:logs:%')::int AS archived_logs
      FROM diagnostic_archive_artifacts`,
      [firstPage.scanned, finalPage.scanned, Math.max(...returnedBytes), oversized.rows[0]!.id, logs.rows[0]!.id]);
    const historical = await pool.query<{ days: string }>(
      `SELECT extract(epoch from (expires_at-captured_at))/86400 AS days
       FROM diagnostic_archive_artifacts WHERE sequence LIKE 'backfill:%'`);
    expect(historical.rows.every((row) => Number(row.days) === 90)).toBe(true);
    const activePage = await readDiagnosticPage(firstOrg, 0, 32, pool);
    expect(JSON.stringify(activePage)).toContain("later reply");
    await pool.query(`DELETE FROM repositories WHERE github_repo_id=$1`, [githubRepo]);
    expect((await readDiagnosticPage(firstOrg, 0, 32, pool)).length).toBe(32);
    expect(await captureDiagnostic(identity(), "provider_request", "stale-worker", "x", pool)).toBe(false);
    await pool.query(`UPDATE diagnostic_archive_consents SET enabled=false WHERE organization_id=$1`, [firstOrg]);
    expect(await readDiagnosticPage(firstOrg, 0, 32, pool)).toEqual([]);
    expect(await captureDiagnostic(identity(), "provider_request", "after-revoke", "x", pool)).toBe(false);
    await pool.query(`UPDATE diagnostic_archive_artifacts SET expires_at=now()-interval '1 day' WHERE organization_id=$1`, [firstOrg]);
    expect(await expireDiagnostics(pool)).toBe(45);
  }, 60_000);
});
