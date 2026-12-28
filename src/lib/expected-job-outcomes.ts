import { isPermanentJobError } from "@/lib/queue";

/**
 * A job can end in the failed state because its input exceeds a documented
 * bound: a pull request with more than 20 actionable threads has no review
 * feedback to process, so the reconciliation job stops at once. No retry could
 * change that, so the job is terminal, and the bound is the product working as
 * designed rather than a service fault.
 *
 * These outcomes keep the failed status, which other readers already rely on,
 * but they are not reported as operational failures and do not count towards
 * the critical queue monitor check. Reporting them there produced most of the
 * weekly error digest and kept "Queue jobs are failing" critical whenever a
 * large pull request was reviewed.
 *
 * Only a PermanentJobError carrying one of these exact markers qualifies. Any
 * other failure, including a bounds error without a marker or the same words on
 * a retryable error, is still a failure.
 */
export const EXPECTED_JOB_OUTCOME_MARKERS = [
  "bounds are invalid: exceeds 20 actionable threads",
  "bounds are invalid: exceeds 20 comments in one thread",
  "bounds are invalid: reply body exceeds 4 KiB",
] as const;

export function isExpectedJobOutcome(error: unknown): boolean {
  if (!isPermanentJobError(error) || !(error instanceof Error)) return false;
  return EXPECTED_JOB_OUTCOME_MARKERS.some((marker) => error.message.includes(marker));
}

/**
 * SQL that is true when a job's stored error is not an expected outcome. A job
 * with no stored error is still a failure, so it counts. The markers are
 * compile-time constants; each is still escaped so the fragment stays a literal
 * comparison.
 */
export function isNotExpectedJobOutcomeSql(column: string): string {
  const conditions = EXPECTED_JOB_OUTCOME_MARKERS.map(
    (marker) =>
      `${column} LIKE '%${marker.replaceAll("'", "''").replaceAll("%", "\\%").replaceAll("_", "\\_")}%'`,
  );
  return `(${column} IS NULL OR NOT (${conditions.join(" OR ")}))`;
}
