import { getDiagnosticPool, getPool } from "@/lib/db";
import { getSealingKey, seal, unseal } from "@/lib/crypto/seal";
import { redactSecrets } from "@/lib/redact";
import type { Pool, QueryConfig } from "pg";

export type DiagnosticKind = "review_input" | "provider_request" | "provider_response" | "provider_error" | "partial_output" | "review_outcome" | "review_log" | "thread_reply";
export type DiagnosticIdentity = {
  organizationId: number;
  githubRepositoryId: number;
  reviewId?: number;
  reviewPublicId?: string;
  generation?: number;
  eventAt?: Date;
};

const secretField = /authorization|cookie|password|secret|token|credential|api[_-]?key|private[_-]?key|session|client[_-]?ip|ip[_-]?address|^ip$/i;
const secretValue = /(?:Bearer\s+\S+|(?:gh[opusr]_|github_pat_|sk-|xox[baprs]-)[A-Za-z0-9_-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)/gi;
const addressValue = /\b(?:\d{1,3}\.){3}\d{1,3}\b|(?<![a-f0-9:])(?:[a-f0-9]{0,4}:){2,}[a-f0-9]{0,4}(?![a-f0-9:])/gi;
const MAX_CONTENT_BYTES = 16 * 1024 * 1024;
const REPLY_BATCH_SIZE = 32;

function structured(value: unknown): unknown {
  if (typeof value === "string") {
    try { return JSON.parse(value) as unknown; } catch { return value; }
  }
  return value;
}

function sanitize(value: unknown): unknown {
  if (typeof value === "string") {
    const parsed = structured(value);
    return parsed === value ? redactSecrets(value).replace(secretValue, "[REDACTED]").replace(addressValue, "[REDACTED]") : sanitize(parsed);
  }
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (!secretField.test(key)) result[key] = sanitize(item);
    }
    return result;
  }
  return value;
}

function validId(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}

/** A shared consent lock fences changes without serializing captures. */
export async function captureDiagnostic(
  identity: DiagnosticIdentity,
  kind: DiagnosticKind,
  sequence: string,
  content: unknown,
  pool: Pick<Pool, "query"> = getDiagnosticPool(),
): Promise<boolean> {
  const inserted = await captureDiagnosticEntries(identity, kind, [{ sequence, content }], pool);
  return inserted === 1;
}

async function captureDiagnosticEntries(
  identity: DiagnosticIdentity, kind: DiagnosticKind,
  entries: readonly { sequence: string; content: unknown }[], pool: Pick<Pool, "query">,
): Promise<number> {
  if (!validId(identity.organizationId) || !validId(identity.githubRepositoryId)) return 0;
  const valid = entries.filter(({ sequence }) => sequence.length > 0 && sequence.length <= 180);
  if (valid.length === 0) return 0;
  const generation = await diagnosticGeneration(identity.organizationId, pool);
  if (generation == null || (identity.generation != null && identity.generation !== generation)) return 0;
  const key = getSealingKey();
  const ciphertexts = valid.map(({ content }) => {
    const clean = JSON.stringify(sanitize(structured(content)));
    if (!clean || Buffer.byteLength(clean) > MAX_CONTENT_BYTES) throw new Error("diagnostic artifact exceeds limit");
    return seal(clean, key);
  });
  const single = valid.length === 1;
  const input = single
    ? "(SELECT $6::text AS sequence, $7::bytea AS ciphertext) AS entry"
    : "unnest($6::text[], $7::bytea[]) AS entry(sequence, ciphertext)";
  const result = await pool.query({
    text: `WITH consent AS (
       SELECT c.organization_id,c.github_organization_id,c.generation,c.retention_days
       FROM diagnostic_archive_consents c JOIN organizations o ON o.id=c.organization_id
       WHERE c.organization_id=$1
         AND o.github_org_id=c.github_organization_id
         AND c.enabled AND c.retention_days=90
         AND ($8::bigint IS NULL OR c.generation=$8)
       FOR SHARE OF c
     )
     INSERT INTO diagnostic_archive_artifacts
      (organization_id, github_organization_id, github_repository_id, review_id, review_public_id,
       generation, kind, sequence, ciphertext, captured_at, expires_at)
     SELECT $1,c.github_organization_id,$2,$3,$4,c.generation,$5,entry.sequence,entry.ciphertext,
       coalesce($9::timestamptz,now()),coalesce($9::timestamptz,now()) + c.retention_days * interval '1 day'
     FROM consent c
     JOIN installations i ON i.org_id=c.organization_id
     JOIN repositories r ON r.installation_id=i.id AND r.github_repo_id=$2
     CROSS JOIN ${input}
     WHERE i.org_id=c.organization_id
       AND ($3::bigint IS NULL OR EXISTS (
         SELECT 1 FROM reviews v WHERE v.id=$3 AND v.repository_id=r.id
           AND v.source_org_id=$1 AND v.source_github_repo_id=$2
           AND ($4::uuid IS NULL OR v.public_id=$4)))
       AND ($3::bigint IS NOT NULL OR $4::uuid IS NULL)
       AND ($9::timestamptz IS NULL OR $9::timestamptz > now()-interval '90 days')
       AND NOT EXISTS (SELECT 1 FROM diagnostic_archive_artifacts a
         WHERE a.organization_id=$1 AND a.generation=c.generation AND a.kind=$5 AND a.sequence=entry.sequence)
     ON CONFLICT DO NOTHING`,
    values:
    [identity.organizationId, identity.githubRepositoryId,
      identity.reviewId ?? null, identity.reviewPublicId ?? null, kind,
      single ? valid[0]!.sequence : valid.map(entry => entry.sequence), single ? ciphertexts[0] : ciphertexts,
      generation, identity.eventAt ?? null],
    query_timeout: 1500,
  } as QueryConfig);
  return result.rowCount ?? 0;
}

/** Capture failures are content-free and never alter publication. */
export async function captureDiagnosticBestEffort(
  identity: DiagnosticIdentity, kind: DiagnosticKind, sequence: string, content: unknown,
  pool?: Pick<Pool, "query">,
): Promise<void> {
  try {
    await captureDiagnostic(identity, kind, sequence, content, pool ?? getDiagnosticPool());
  } catch (error) {
    await recordDiagnosticFailure(identity, kind, error, pool);
  }
}

/** Submit one bounded write at a time instead of queueing each observed reply on the diagnostic pool. */
export async function captureThreadRepliesBestEffort(
  identity: DiagnosticIdentity, replies: readonly { commentId: number }[], pool?: Pick<Pool, "query">,
): Promise<void> {
  for (let offset = 0; offset < replies.length; offset += REPLY_BATCH_SIZE) {
    const entries = replies.slice(offset, offset + REPLY_BATCH_SIZE)
      .map(reply => ({ sequence: `github:${reply.commentId}`, content: reply }));
    try {
      await captureDiagnosticEntries(identity, "thread_reply", entries, pool ?? getDiagnosticPool());
    } catch (error) {
      await recordDiagnosticFailure(identity, "thread_reply", error, pool, entries.length);
    }
  }
}

export async function recordDiagnosticFailure(identity: DiagnosticIdentity, kind: DiagnosticKind,
  error: unknown, pool?: Pick<Pool, "query">, occurrences = 1): Promise<void> {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  let failureCode = "capture_failed";
  if (code === "55P03") failureCode = "database_lock_unavailable";
  if (code === "57014") failureCode = "database_query_canceled";
  if (code === undefined && error instanceof Error && error.message === "timeout exceeded when trying to connect") {
    failureCode = "database_pool_checkout_timeout";
  }
  try {
    await (pool ?? getDiagnosticPool()).query({
      text: `INSERT INTO diagnostic_archive_failures (organization_id, review_id, kind, failure_code)
        SELECT $1,$2,$3,$4 FROM generate_series(1,$5::int)`,
      values: [identity.organizationId, identity.reviewId ?? null, kind, failureCode, occurrences],
      query_timeout: 1500,
    } as QueryConfig);
  } catch {
    console.error("diagnostic archive capture failed", { organizationId: identity.organizationId,
      reviewId: identity.reviewId ?? null, kind, failureCode, occurrences });
  }
}

/** Private operator read, fenced to current consent and a stable organization id. */
export async function readDiagnosticPage(organizationId: number, afterId = 0, limit = 32,
  pool: Pick<Pool, "query"> = getPool()) {
  if (!validId(organizationId) || !Number.isSafeInteger(afterId) || afterId < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 32) throw new Error("invalid diagnostic query");
  const rows = await pool.query<{ id: string; kind: DiagnosticKind; sequence: string; ciphertext: Buffer; captured_at: Date; expires_at: Date }>(
    `SELECT a.id,a.kind,a.sequence,a.ciphertext,a.captured_at,a.expires_at
     FROM diagnostic_archive_artifacts a JOIN diagnostic_archive_consents c
       ON c.organization_id=a.organization_id AND c.generation=a.generation
     JOIN organizations o ON o.id=c.organization_id AND o.github_org_id=c.github_organization_id
     WHERE a.organization_id=$1 AND a.github_organization_id=c.github_organization_id
       AND c.enabled AND a.expires_at>now() AND a.id>$2
     ORDER BY a.id LIMIT $3`, [organizationId, afterId, limit],
  );
  return rows.rows.map((row) => ({ id: row.id, kind: row.kind, sequence: row.sequence,
    capturedAt: row.captured_at, expiresAt: row.expires_at,
    content: JSON.parse(unseal(row.ciphertext, getSealingKey())) as unknown }));
}

export async function diagnosticMetadata(organizationId: number, pool: Pick<Pool, "query"> = getPool()) {
  if (!validId(organizationId)) throw new Error("invalid diagnostic organization");
  const result = await pool.query(
    `SELECT c.enabled,c.generation,c.retention_days,
       count(a.id)::integer AS artifact_count,min(a.expires_at) AS earliest_expiry
     FROM diagnostic_archive_consents c JOIN organizations o
       ON o.id=c.organization_id AND o.github_org_id=c.github_organization_id
     LEFT JOIN diagnostic_archive_artifacts a
       ON a.organization_id=c.organization_id AND a.generation=c.generation AND a.expires_at>now()
     WHERE c.organization_id=$1 GROUP BY c.enabled,c.generation,c.retention_days`, [organizationId],
  );
  return result.rows[0] ?? null;
}

/** Private operator action; exact GitHub account identity is required. */
export async function enableDiagnosticConsent(slug: string,
  githubOrganizationId: number, pool: Pick<Pool, "query"> = getPool()): Promise<boolean> {
  if (!validId(githubOrganizationId)) throw new Error("invalid diagnostic organization");
  const result = await pool.query(
    `INSERT INTO diagnostic_archive_consents
       (organization_id,github_organization_id,enabled,generation)
     SELECT id,github_org_id,true,1 FROM organizations
     WHERE lower(slug)=lower($1) AND github_org_id=$2
       AND EXISTS (SELECT 1 FROM installations i
         WHERE i.org_id=organizations.id AND i.account_type IN ('Organization','User'))
     ON CONFLICT (organization_id) DO UPDATE SET enabled=true,
       generation=diagnostic_archive_consents.generation +
         CASE WHEN diagnostic_archive_consents.enabled
           AND diagnostic_archive_consents.github_organization_id=EXCLUDED.github_organization_id
           THEN 0 ELSE 1 END,
       github_organization_id=EXCLUDED.github_organization_id,changed_at=now()
     RETURNING organization_id`, [slug, githubOrganizationId],
  );
  return result.rowCount === 1;
}

export async function revokeDiagnosticConsent(organizationId: number, githubOrganizationId: number,
  pool: Pick<Pool, "query"> = getPool()): Promise<boolean> {
  if (!validId(organizationId) || !validId(githubOrganizationId)) throw new Error("invalid diagnostic organization");
  const result = await pool.query(
    `UPDATE diagnostic_archive_consents c SET enabled=false,generation=generation+1,changed_at=now()
     FROM organizations o WHERE c.organization_id=$1 AND c.github_organization_id=$2
       AND o.id=c.organization_id AND o.github_org_id=$2 AND c.enabled`,
    [organizationId, githubOrganizationId],
  );
  return result.rowCount === 1;
}

export async function diagnosticGeneration(organizationId: number,
  pool?: Pick<Pool, "query">): Promise<number | null> {
  if (!validId(organizationId)) return null;
  const result = await (pool ?? getDiagnosticPool()).query<{ generation: string }>({
    text: `SELECT c.generation FROM diagnostic_archive_consents c JOIN organizations o
       ON o.id=c.organization_id AND o.github_org_id=c.github_organization_id
     WHERE c.organization_id=$1 AND c.enabled AND c.retention_days=90`,
    values: [organizationId], query_timeout: 1500,
  } as QueryConfig);
  return result.rowCount === 1 ? Number(result.rows[0]!.generation) : null;
}

/** Bounded private backfill. Returns metadata only; source content is sealed during capture. */
export async function backfillDiagnosticPage(
  organizationId: number, githubOrganizationId: number,
  source: "reviews" | "logs" | "feedback_jobs", afterId = 0, limit = 32,
  pool: Pick<Pool, "query"> = getDiagnosticPool(),
): Promise<{ nextCursor: number; scanned: number; captured: number }> {
  if (!validId(organizationId) || !validId(githubOrganizationId) ||
      !Number.isSafeInteger(afterId) || afterId < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 32)
    throw new Error("invalid diagnostic backfill");
  const generation = await diagnosticGeneration(organizationId, pool);
  const org = await pool.query<{ github_org_id: string }>(
    `SELECT github_org_id FROM organizations WHERE id=$1 AND github_org_id=$2`,
    [organizationId, githubOrganizationId],
  );
  if (generation == null || org.rowCount !== 1)
    throw new Error("diagnostic consent or organization identity changed");
  type SourceRow = { id: string; review_id: string | null; public_id: string | null;
    github_repo_id: string; occurred_at: Date; content: Buffer };
  const queries = {
    reviews: `SELECT v.id,v.id AS review_id,v.public_id,r.github_repo_id,
       coalesce(v.finished_at,v.started_at,v.queued_at) AS occurred_at,
       jsonb_build_object('status',v.status,'envelope',v.envelope,'errorMessage',v.error_message) AS content
       FROM reviews v JOIN repositories r ON r.id=v.repository_id
       JOIN installations i ON i.id=r.installation_id
       WHERE i.org_id=$1 AND v.source_org_id=$1 AND v.source_github_repo_id=r.github_repo_id
         AND v.status IN ('completed','failed')
         AND v.id>$2 AND coalesce(v.finished_at,v.started_at,v.queued_at)>now()-interval '90 days'
       ORDER BY v.id LIMIT $3`,
    logs: `SELECT l.id,v.id AS review_id,v.public_id,r.github_repo_id,l.at AS occurred_at,
       jsonb_build_object('line',l.line,'seq',l.seq) AS content
       FROM review_logs l JOIN reviews v ON v.id=l.review_id
       JOIN repositories r ON r.id=v.repository_id JOIN installations i ON i.id=r.installation_id
       WHERE i.org_id=$1 AND v.source_org_id=$1 AND v.source_github_repo_id=r.github_repo_id
         AND l.id>$2 AND l.at>now()-interval '90 days' ORDER BY l.id LIMIT $3`,
    feedback_jobs: `SELECT j.id,NULL::bigint AS review_id,NULL::uuid AS public_id,
       r.github_repo_id,j.created_at AS occurred_at,
       jsonb_build_object('reviewFeedback',j.payload->'reviewFeedback',
         'coalescedReviewFeedback',j.payload->'_postilCoalescedReviewPayload'->'reviewFeedback',
         'lastError',j.last_error,'status',j.status) AS content
       FROM jobs j JOIN repositories r ON j.payload->>'githubRepoId'=r.github_repo_id::text
       JOIN installations i ON i.id=r.installation_id
       WHERE j.kind IN ('review','review-feedback') AND j.id>$2 AND j.created_at>now()-interval '90 days'
         AND i.org_id=$1 AND j.payload->>'sourceOrgId'=$1::text
         AND (j.payload ? 'reviewFeedback' OR
           j.payload->'_postilCoalescedReviewPayload' ? 'reviewFeedback')
       ORDER BY j.id LIMIT $3`,
  };
  // PostgreSQL must bound the value before pg receives it. Fetching one row at a
  // time also prevents a page of otherwise valid artifacts accumulating in RAM.
  const query = `SELECT id,review_id,public_id,github_repo_id,occurred_at,
      substring(convert_to(content::text,'UTF8') from 1 for $4) AS content
    FROM (${queries[source]}) source_row`;
  let captured = 0;
  let scanned = 0;
  let nextCursor = afterId;
  for (; scanned < limit;) {
    const result = await pool.query<SourceRow>({ text: query,
      values: [organizationId, nextCursor, 1, MAX_CONTENT_BYTES + 1], query_timeout: 3000 } as QueryConfig);
    if (result.rows.length === 0) break;
    const row = result.rows[0]!;
    if (row.content.length > MAX_CONTENT_BYTES)
      throw new Error(`diagnostic backfill source ${source}:${row.id} exceeds artifact limit`);
    const kind: DiagnosticKind = source === "reviews" ? "review_outcome"
      : source === "logs" ? "review_log" : "thread_reply";
    if (await captureDiagnostic({ organizationId, githubRepositoryId: Number(row.github_repo_id),
      reviewId: row.review_id == null ? undefined : Number(row.review_id),
      reviewPublicId: row.public_id ?? undefined, generation, eventAt: row.occurred_at },
    kind, `backfill:${source}:${row.id}`, JSON.parse(row.content.toString("utf8")) as unknown, pool)) captured++;
    nextCursor = Number(row.id);
    scanned++;
  }
  return { nextCursor, scanned, captured };
}

/** The caller schedules this periodically. Expired rows are invisible to reads even before sweep. */
export async function expireDiagnostics(pool: Pick<Pool, "query"> = getDiagnosticPool()): Promise<number> {
  const result = await pool.query({
    text: `DELETE FROM diagnostic_archive_artifacts WHERE id IN
       (SELECT id FROM diagnostic_archive_artifacts WHERE expires_at<=now() ORDER BY id LIMIT 500)`,
    query_timeout: 1500,
  } as QueryConfig);
  const failures = await pool.query({
    text: `DELETE FROM diagnostic_archive_failures WHERE id IN
       (SELECT id FROM diagnostic_archive_failures
        WHERE occurred_at<=now()-interval '90 days' ORDER BY id LIMIT 500)`,
    query_timeout: 1500,
  } as QueryConfig);
  return (result.rowCount ?? 0) + (failures.rowCount ?? 0);
}
