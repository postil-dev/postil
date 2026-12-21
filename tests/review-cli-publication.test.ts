import { describe, expect, test } from "bun:test";

import type { Envelope } from "@/lib/envelope";
import {
  hostedReviewAdvisoryConclusion,
  ingestCompletedHostedReview,
  publicationSkippedForChangedSnapshot,
} from "@/worker/review";

const envelope = JSON.stringify({
  version: 1,
  summary: "No merge-relevant findings.",
  silent: true,
  findings: [],
  resolved: [],
  counts: { info: 0, warn: 0, error: 0, suppressed: 0, ungrounded: 0 },
  confidenceBuckets: [0, 0, 0, 0, 0],
  gate: { failOn: "error", failing: false, blockOnKinds: [] },
  modelUsed: "z-ai/glm-5.2",
  usage: { promptTokens: 100, completionTokens: 20 },
  durationMs: 1000,
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  sinceSha: null,
});

describe("hosted CLI publication result", () => {
  test("trusts a validated pre-publication envelope when shutdown removes the exit code", () => {
    const result = ingestCompletedHostedReview({
      exitCode: null,
      stdout: envelope,
      stderr: "worker sent SIGTERM after terminal check publication",
      interrupted: true,
    });

    expect(result.silent).toBe(true);
    expect(result.gateFailing).toBe(false);
    expect(result.modelUsed).toBe("z-ai/glm-5.2");
  });

  test("retains a completed envelope after strict GitHub publication fails", () => {
    const result = ingestCompletedHostedReview({
      exitCode: 2,
      stdout: envelope,
      stderr:
        `${"successful GitHub read\n".repeat(100)}postil: error: required hosted check publication failed: 503 Service Unavailable`,
    });

    expect(result.silent).toBe(true);
    expect(result.gateFailing).toBe(false);
    expect(result.modelUsed).toBe("z-ai/glm-5.2");
  });

  test("retains a completed envelope when strict review delivery fails", () => {
    const result = ingestCompletedHostedReview({
      exitCode: 2,
      stdout: envelope,
      stderr:
        "postil: error: required hosted review publication failed: GitHub review post failed: 500 Internal Server Error",
    });

    expect(result.silent).toBe(true);
    expect(result.gateFailing).toBe(false);
    expect(result.modelUsed).toBe("z-ai/glm-5.2");
  });

  test("does not accept an arbitrary exit-2 envelope", () => {
    expect(() =>
      ingestCompletedHostedReview({
        exitCode: 2,
        stdout: envelope,
        stderr: "postil: error: invalid local configuration",
      }),
    ).toThrow("postil CLI exited with code 2");
  });

  test("fails when strict publication has no valid envelope", () => {
    expect(() =>
      ingestCompletedHostedReview({
        exitCode: 2,
        stdout: "",
        stderr: "postil: error: required hosted publication failed",
      }),
    ).toThrow("publication failed without a valid envelope");
  });
});

describe("publication skipped for a changed pull request snapshot", () => {
  test("recognizes a check-completion skip from a moved head", () => {
    expect(
      publicationSkippedForChangedSnapshot(
        "postil: error: required hosted check publication failed: check completion skipped because the pull request snapshot changed after review",
      ),
    ).toBe(true);
  });

  test("recognizes a combined check-and-delivery skip from a moved head", () => {
    expect(
      publicationSkippedForChangedSnapshot(
        "postil: error: required hosted publication failed: check completion: check completion skipped because the pull request snapshot changed after review; review delivery: required review publication skipped because the pull request snapshot changed after review",
      ),
    ).toBe(true);
  });

  test("recognizes a delivery skip naming the PR snapshot from the hosted CLI", () => {
    expect(
      publicationSkippedForChangedSnapshot(
        "postil: error: required hosted review publication failed: GitHub review delivery skipped because the PR snapshot changed reviewed_head=edbc833c39de reviewed_target=cb379f7bc951",
      ),
    ).toBe(true);
  });

  test("does not treat an ordinary transient publication failure as a moved head", () => {
    expect(
      publicationSkippedForChangedSnapshot(
        "postil: error: required hosted check publication failed: 503 Service Unavailable",
      ),
    ).toBe(false);
  });

  test("does not match on an unrelated error", () => {
    expect(
      publicationSkippedForChangedSnapshot(
        "postil: error: invalid local configuration",
      ),
    ).toBe(false);
  });
});

describe("hosted review advisory conclusion", () => {
  const operationalEnvelope = {
    findings: [{ path: ".postil/model-output" }],
  } as Pick<Envelope, "findings">;

  test("lets a moved snapshot supersede a publication failure envelope", () => {
    expect(hostedReviewAdvisoryConclusion(operationalEnvelope, true)).toBe("success");
  });

  test("still fails an operational envelope without a moved snapshot", () => {
    expect(hostedReviewAdvisoryConclusion(operationalEnvelope, false)).toBe("failure");
  });
});
