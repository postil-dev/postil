import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  EXPECTED_JOB_OUTCOME_MARKERS,
  isExpectedJobOutcome,
  isNotExpectedJobOutcomeSql,
} from "@/lib/expected-job-outcomes";
import { PermanentJobError } from "@/lib/queue";
import { serializeReviewFeedback, type ReviewFeedbackContext } from "@/lib/review-feedback";

const BOUND_PREFIX = "review feedback context identity or bounds are invalid";

function comment(body = "review comment"): ReviewFeedbackContext["threads"][number]["comments"][number] {
  return {
    commentId: 11,
    author: { id: 7, login: "octocat" },
    body,
    updatedAt: "2026-12-28T10:00:00Z",
  };
}

function thread(comments = [comment()]): ReviewFeedbackContext["threads"][number] {
  return { findingId: "finding-1", rootCommentId: 10, resolved: false, comments };
}

function context(threads: ReviewFeedbackContext["threads"]): ReviewFeedbackContext {
  return {
    version: 1,
    repository: "octo/repo",
    prNumber: 1,
    headSha: "a".repeat(40),
    threads,
  };
}

/** Input the feedback schema refuses for a documented bound, paired with the marker it must carry. */
const BOUND_INPUTS: Array<[string, ReviewFeedbackContext]> = [
  [EXPECTED_JOB_OUTCOME_MARKERS[0], context(Array.from({ length: 21 }, () => thread()))],
  [EXPECTED_JOB_OUTCOME_MARKERS[1], context([thread(Array.from({ length: 21 }, () => comment()))])],
  [EXPECTED_JOB_OUTCOME_MARKERS[2], context([thread([comment("x".repeat(4 * 1024 + 1))])])],
];

describe("expected job outcomes", () => {
  test.each([...BOUND_INPUTS])("recognises the real bounds error %s", (marker, input) => {
    let thrown: unknown;
    try {
      serializeReviewFeedback(input);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PermanentJobError);
    expect((thrown as Error).message).toContain(marker);
    expect((thrown as Error).message.startsWith(BOUND_PREFIX)).toBe(true);
    expect(isExpectedJobOutcome(thrown)).toBe(true);
  });

  test("keeps every other failure a failure", () => {
    expect(isExpectedJobOutcome(new PermanentJobError(BOUND_PREFIX))).toBe(false);
    expect(isExpectedJobOutcome(new PermanentJobError("review feedback exceeds 128 comments"))).toBe(false);
    expect(isExpectedJobOutcome(new Error(`${BOUND_PREFIX}${EXPECTED_JOB_OUTCOME_MARKERS[0]}`))).toBe(false);
    expect(isExpectedJobOutcome(`${BOUND_PREFIX}${EXPECTED_JOB_OUTCOME_MARKERS[0]}`)).toBe(false);
    expect(isExpectedJobOutcome(undefined)).toBe(false);
  });

  test("builds SQL that excludes only rows carrying a marker", () => {
    const sql = isNotExpectedJobOutcomeSql("last_error");
    expect(sql.startsWith("(last_error IS NULL OR NOT (last_error LIKE '%")).toBe(true);
    expect(sql).toContain("%' OR last_error LIKE '%");
    expect(sql.endsWith("%'))")).toBe(true);
    for (const marker of EXPECTED_JOB_OUTCOME_MARKERS) expect(sql).toContain(marker);
  });

  test("both failed-job counts apply the exclusion", () => {
    const monitoring = readFileSync(new URL("../src/lib/private-monitoring.ts", import.meta.url), "utf8");
    const metrics = readFileSync(new URL("../src/app/api/metrics/route.ts", import.meta.url), "utf8");
    const call = 'isNotExpectedJobOutcomeSql("last_error")';
    expect(monitoring).toContain(call);
    expect(monitoring).toContain(") AS failed_jobs");
    expect(metrics).toContain(call);
    expect(metrics).toContain(") AS failed_job");
  });
});
