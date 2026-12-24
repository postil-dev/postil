import { beforeEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";

const realDb = await import("@/lib/db");
const realChecks = await import("@/lib/github/checks");
const realAppAuth = await import("@/lib/github/app-auth");

const activeReviews = [{ id: 10, advisoryCheckRunId: 11, gateCheckRunId: 22 }];
const transitions: Array<Record<string, unknown>> = [];
const completions: Array<{
  id: number;
  conclusion: string;
  title: string;
  summary: string;
  detailsUrl?: string;
}> = [];
const failingCompletionIds = new Set<number>();
let reconciledCheckRunId: number | null = null;
const verifiedCompletionIds: number[] = [];
let organizationGateEnabled = true;

function fakeDb() {
  return {
    select() {
      const chain = {
        from() {
          return chain;
        },
        where() {
          return Promise.resolve(activeReviews);
        },
      };
      return chain;
    },
    update() {
      const chain = {
        set(values: Record<string, unknown>) {
          transitions.push(values);
          return chain;
        },
        where() {
          return chain;
        },
        returning() {
          return Promise.resolve([{ id: 10 }]);
        },
      };
      return chain;
    },
  };
}

mock.module("@/lib/db", () => ({
  ...realDb,
  getDb: () => fakeDb(),
}));

mock.module("@/lib/github/app-auth", () => ({
  ...realAppAuth,
  getInstallationToken: async () => "test-token",
}));

mock.module("@/lib/github/checks", () => ({
  ...realChecks,
  findCheckRunByExternalId: async () => reconciledCheckRunId,
  completeCheckRun: async (
    _token: string,
    _repo: string,
    id: number,
    conclusion: string,
    title: string,
    summary: string,
    _signal?: AbortSignal,
    detailsUrl?: string,
  ) => {
    if (failingCompletionIds.has(id))
      throw new Error(`check-run ${id} unavailable`);
    completions.push({
      id,
      conclusion,
      title,
      summary,
      ...(detailsUrl ? { detailsUrl } : {}),
    });
  },
  completeExpectedCheckRun: async (
    _token: string,
    _repo: string,
    expected: { id: number; conclusion: string; detailsUrl?: string },
    title: string,
    summary: string,
  ) => {
    if (failingCompletionIds.has(expected.id))
      throw new Error(`check-run ${expected.id} unavailable`);
    verifiedCompletionIds.push(expected.id);
    completions.push({
      id: expected.id,
      conclusion: expected.conclusion,
      title,
      summary,
      ...(expected.detailsUrl ? { detailsUrl: expected.detailsUrl } : {}),
    });
  },
}));

mock.module("@/lib/gate-mode", () => ({
  getInstallationGateEnabled: async () => organizationGateEnabled,
  getOrganizationGateEnabled: async () => organizationGateEnabled,
  lockOrganizationGateMode: async () => organizationGateEnabled,
}));

const {
  completeHostedInferenceDisabledCheckRuns,
  failCheckRuns,
  runCheckRunCleanupJob,
  supersedeActiveReviews,
  validateCheckRunCleanupPayload,
} = await import("@/worker/review");

beforeEach(() => {
  transitions.length = 0;
  completions.length = 0;
  failingCompletionIds.clear();
  reconciledCheckRunId = null;
  verifiedCompletionIds.length = 0;
  organizationGateEnabled = true;
});

describe("review terminal check-runs", () => {
  test("requires immutable identity evidence for ambiguous cleanup", () => {
    expect(() =>
      validateCheckRunCleanupPayload({
        installationId: 42,
        repoFullName: "postil-dev/postil",
        advisoryCheckRunId: null,
        gateCheckRunId: null,
        advisoryCheckRunMayExist: true,
        message: "GitHub check-run creation was ambiguous",
      }),
    ).toThrow("check-run cleanup job payload is malformed");
  });

  test("disabled hosted inference leaves both checks neutral without provider detail", async () => {
    await completeHostedInferenceDisabledCheckRuns(
      "test-token",
      "postil-dev/postil",
      11,
      22,
    );

    expect(completions).toEqual([
      {
        id: 11,
        conclusion: "neutral",
        title: "Review unavailable",
        summary:
          "Postil did not run a review for this commit. No review comment or verdict was published.",
      },
      {
        id: 22,
        conclusion: "neutral",
        title: "Review unavailable",
        summary:
          "Postil did not run a review for this commit. No review comment or verdict was published.",
      },
    ]);
    expect(JSON.stringify(completions)).not.toMatch(/provider|model/i);
  });

  test("disabled hosted inference attempts both neutral completions without throwing", async () => {
    failingCompletionIds.add(11);

    await expect(
      completeHostedInferenceDisabledCheckRuns(
        "test-token",
        "postil-dev/postil",
        11,
        22,
      ),
    ).resolves.toBe(false);

    expect(completions).toEqual([
      {
        id: 22,
        conclusion: "neutral",
        title: "Review unavailable",
        summary:
          "Postil did not run a review for this commit. No review comment or verdict was published.",
      },
    ]);
  });

  test("neutral cleanup fails closed so the queue retries unresolved checks", async () => {
    failingCompletionIds.add(11);

    await expect(
      completeHostedInferenceDisabledCheckRuns(
        "test-token",
        "postil-dev/postil",
        11,
        22,
        true,
      ),
    ).rejects.toThrow("could not neutralize unavailable review check-runs");
    expect(
      completions.map(({ id, conclusion }) => ({ id, conclusion })),
    ).toEqual([{ id: 22, conclusion: "neutral" }]);
  });

  test("superseded reviews neutralize both checks with the replacement head", async () => {
    const count = await supersedeActiveReviews({
      repositoryId: 5,
      prNumber: 313,
      newHeadSha: "new-head-sha",
      repoFullName: "postil-dev/postil",
      token: "test-token",
    });

    expect(count).toBe(1);
    expect(transitions).toHaveLength(1);
    expect(transitions[0]!.status).toBe("stale");
    expect(completions).toEqual([
      {
        id: 22,
        conclusion: "neutral",
        title: "Review superseded",
        summary: "superseded by a newer review of new-head-sha",
      },
      {
        id: 11,
        conclusion: "neutral",
        title: "Review superseded",
        summary: "superseded by a newer review of new-head-sha",
      },
    ]);
  });

  test("operational failure fails both the gate and review checks", async () => {
    await failCheckRuns(
      "test-token",
      "postil-dev/postil",
      11,
      22,
      "worker stopped",
    );

    expect(
      completions.map(({ id, conclusion }) => ({ id, conclusion })),
    ).toEqual([
      { id: 22, conclusion: "failure" },
      { id: 11, conclusion: "failure" },
    ]);
    expect(
      completions.every(({ summary }) => !summary.includes("worker stopped")),
    ).toBe(true);
    expect(completions[0]?.summary).toContain("no review verdict exists");
  });

  test.each([1, 2])("capacity cleanup renders safe count %s without suggesting the same retry", async (count) => {
    const diagnostic = `private diagnostic ${crypto.randomUUID()}`;
    await runCheckRunCleanupJob({
      installationId: 42, repoFullName: "postil-dev/postil",
      advisoryCheckRunId: 11, gateCheckRunId: 22, message: diagnostic,
      coverageCapacity: { unreviewedHunks: count },
    });
    expect(completions).toHaveLength(2);
    for (const completion of completions) {
      expect(completion.conclusion).toBe("failure");
      expect(completion.title).toBe("Review coverage incomplete");
      expect(completion.summary).toContain(`${count} source ${count === 1 ? "hunk" : "hunks"} unreviewed`);
      expect(completion.summary).toContain("Partial findings are retained");
      expect(completion.summary).toContain("Reduce the size of the change");
      expect(completion.summary).not.toMatch(/Push again|re-request/i);
      expect(completion.summary).not.toContain(diagnostic);
    }
  });

  test("capacity metadata rejects malformed or contradictory cleanup before publishing", async () => {
    for (const coverageCapacity of [null, {}, [], { unreviewedHunks: 0 },
      { unreviewedHunks: -1 }, { unreviewedHunks: 1.5 }, { unreviewedHunks: "2" },
      { unreviewedHunks: 0x1_0000_0000 }]) {
      await expect(runCheckRunCleanupJob({
        installationId: 42, repoFullName: "postil-dev/postil",
        advisoryCheckRunId: 11, gateCheckRunId: 22, message: "private detail",
        coverageCapacity: coverageCapacity as { unreviewedHunks: number },
      })).rejects.toThrow("check-run cleanup job payload is malformed");
    }
    for (const conflict of [{ intent: "neutralize" as const }, { publicationIncomplete: true }]) {
      await expect(runCheckRunCleanupJob({
        installationId: 42, repoFullName: "postil-dev/postil",
        advisoryCheckRunId: 11, gateCheckRunId: 22, message: "private detail",
        coverageCapacity: { unreviewedHunks: 2 }, ...conflict,
      })).rejects.toThrow("check-run cleanup job payload is malformed");
    }
    expect(completions).toEqual([]);
  });

  test("public failure output links the private run without exposing provider detail", async () => {
    await failCheckRuns(
      "test-token",
      "postil-dev/postil",
      11,
      22,
      "provider secret detail",
      undefined,
      false,
      "https://postil.dev/orgs/postil-dev/runs/run-id",
    );

    expect(
      completions.every(
        ({ summary }) => !summary.includes("provider secret detail"),
      ),
    ).toBe(true);
    expect(completions[0]?.summary).toContain(
      "[Review details](https://postil.dev/orgs/postil-dev/runs/run-id)",
    );
    expect(completions.map(({ detailsUrl }) => detailsUrl)).toEqual([
      "https://postil.dev/orgs/postil-dev/runs/run-id",
      "https://postil.dev/orgs/postil-dev/runs/run-id",
    ]);
  });

  test("publication cleanup verifies exact identities and names the publication failure", async () => {
    await failCheckRuns(
      "test-token",
      "postil-dev/postil",
      11,
      22,
      "check-run 22 is not completed",
      undefined,
      true,
      "https://postil.dev/orgs/postil-dev/runs/run-id",
      {
        advisory: {
          id: 11,
          name: "postil/review",
          externalId: "postil:run-id:review",
          headSha: "head-sha",
        },
        gate: {
          id: 22,
          name: "postil/gate",
          externalId: "postil:run-id:gate",
          headSha: "head-sha",
        },
        publicationIncomplete: true,
      },
    );

    expect(verifiedCompletionIds).toEqual([22, 11]);
    expect(completions.map(({ title }) => title)).toEqual([
      "Review publication incomplete",
      "Review publication incomplete",
    ]);
    expect(completions[0]?.summary).toContain(
      "GitHub did not receive the complete result",
    );
    expect(completions[0]?.summary).toContain(
      "[Review details](https://postil.dev/orgs/postil-dev/runs/run-id)",
    );
  });

  test("publication cleanup rejects incomplete identity evidence", async () => {
    await expect(
      failCheckRuns(
        "test-token",
        "postil-dev/postil",
        11,
        22,
        "publication failed",
        undefined,
        true,
        undefined,
        { publicationIncomplete: true },
      ),
    ).rejects.toThrow("requires the exact GitHub check-run identities");
    expect(completions).toEqual([]);
  });

  test("failure diagnostics report each known check independently", async () => {
    const report = (advisory: number | null, gate: number | null) =>
      failCheckRuns("test-token", "postil-dev/postil", advisory, gate, "worker stopped");

    expect(await report(null, null)).toBe("failure checks advisory=no_id gate=no_id");
    expect(completions).toHaveLength(0);
    expect(await report(11, null)).toBe("failure checks advisory=acknowledged gate=no_id");
    expect(await report(11, 22)).toBe("failure checks advisory=acknowledged gate=acknowledged");

    failingCompletionIds.add(22);
    expect(await report(11, 22)).toBe("failure checks advisory=acknowledged gate=unconfirmed");
    failingCompletionIds.add(11);
    expect(await report(11, 22)).toBe("failure checks advisory=unconfirmed gate=unconfirmed");
    expect(completions.map(({ id }) => id)).toEqual([11, 22, 11, 11]);
  });

  test("strict cleanup rejects when a check-run remains incomplete", async () => {
    failingCompletionIds.add(22);

    await expect(
      failCheckRuns(
        "test-token",
        "postil-dev/postil",
        11,
        22,
        "watchdog deadline",
        undefined,
        true,
      ),
    ).rejects.toThrow("could not complete failed review check-runs");
    expect(completions.map(({ id }) => id)).toEqual([11]);
  });

  test("failure cleanup is idempotent for already terminal check-runs", async () => {
    await failCheckRuns(
      "test-token",
      "postil-dev/postil",
      11,
      22,
      "publication failed",
    );
    await failCheckRuns(
      "test-token",
      "postil-dev/postil",
      11,
      22,
      "publication failed",
    );

    expect(
      completions.map(({ id, conclusion }) => ({ id, conclusion })),
    ).toEqual([
      { id: 22, conclusion: "failure" },
      { id: 11, conclusion: "failure" },
      { id: 22, conclusion: "failure" },
      { id: 11, conclusion: "failure" },
    ]);
  });

  test("operational failure leaves an advisory gate neutral", async () => {
    await failCheckRuns(
      "test-token",
      "postil-dev/postil",
      11,
      22,
      "publication failed",
      undefined,
      false,
      "https://postil.dev/orgs/postil-dev/runs/run-id",
      undefined,
      false,
    );

    expect(completions.map(({ id, conclusion, title }) => ({ id, conclusion, title })))
      .toEqual([
        { id: 22, conclusion: "neutral", title: "Postil gate is advisory" },
        { id: 11, conclusion: "failure", title: "Review did not complete" },
      ]);
    expect(completions.map(({ detailsUrl }) => detailsUrl)).toEqual([
      "https://postil.dev/orgs/postil-dev/runs/run-id",
      "https://postil.dev/orgs/postil-dev/runs/run-id",
    ]);
  });

  test("durable watchdog cleanup resolves advisory mode at execution time", async () => {
    organizationGateEnabled = false;
    await runCheckRunCleanupJob({
      installationId: 42,
      repoFullName: "postil-dev/postil",
      advisoryCheckRunId: 11,
      gateCheckRunId: 22,
      message: "worker stopped",
    });

    expect(completions.map(({ id, conclusion, title }) => ({ id, conclusion, title })))
      .toEqual([
        { id: 22, conclusion: "neutral", title: "Postil gate is advisory" },
        { id: 11, conclusion: "failure", title: "Review did not complete" },
      ]);
  });

  test("queued publication cleanup keeps the exact run identity", async () => {
    await runCheckRunCleanupJob({
      installationId: 42,
      repoFullName: "postil-dev/postil",
      advisoryCheckRunId: 11,
      gateCheckRunId: 22,
      headSha: "head-sha",
      advisoryCheckExternalId: "postil:run-id:review",
      gateCheckExternalId: "postil:run-id:gate",
      message: "publication verification failed",
      detailsUrl: "https://postil.dev/orgs/postil-dev/runs/run-id",
      intent: "fail",
      publicationIncomplete: true,
    });

    expect(verifiedCompletionIds).toEqual([22, 11]);
    expect(completions.every(({ title }) =>
      title === "Review publication incomplete"
    )).toBe(true);
    expect(completions.map(({ detailsUrl }) => detailsUrl)).toEqual([
      "https://postil.dev/orgs/postil-dev/runs/run-id",
      "https://postil.dev/orgs/postil-dev/runs/run-id",
    ]);
  });

  test("cleanup completes known checks before retrying an unresolved ambiguous peer", async () => {
    await expect(
      runCheckRunCleanupJob({
        installationId: 42,
        repoFullName: "postil-dev/postil",
        advisoryCheckRunId: 11,
        gateCheckRunId: null,
        headSha: "head-sha",
        gateCheckExternalId: "postil:run:gate",
        gateCheckRunMayExist: true,
        message: "worker stopped",
      }),
    ).rejects.toThrow(
      "check-run cleanup remains incomplete: ambiguous gate check-run postil:run:gate is not visible on GitHub",
    );

    expect(
      completions.map(({ id, conclusion }) => ({ id, conclusion })),
    ).toEqual([{ id: 11, conclusion: "failure" }]);
  });
});

describe("check run details link", () => {
  test("both check runs are created pointing at the review page", () => {
    // The advisory run is created before the review finishes, so a reader who
    // opens "View more details" while it is still running gets whatever target
    // it was created with. Created without one, GitHub falls back to the App's
    // homepage, which is where the reader lands for the whole run.
    const source = readFileSync("src/worker/review.ts", "utf8");
    const creations = [
      ...source.matchAll(/createCheckRun\([\s\S]{0,400}?\n\s*\{([\s\S]{0,300}?)\},\n\s*\)/gu),
    ].map((match) => match[1]!);
    expect(creations.length).toBeGreaterThanOrEqual(2);
    for (const options of creations) {
      expect(options).toContain("detailsUrl");
    }
  });
});
