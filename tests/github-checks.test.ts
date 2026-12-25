import { afterEach, describe, expect, test } from "bun:test";

import {
  addCommentReaction,
  AmbiguousCheckRunCreationError,
  comparePullRequestSnapshotTimes,
  completeExpectedCheckRun,
  createCheckRun,
  GitHubHttpError,
  findCheckRunByExternalId,
  findIssueCommentByMarker,
  findPullRequestReviewCommentByMarker,
  getPullRequestReviewComment,
  getPullRequestReviewContext,
  listOpenPullRequestHeadsPage,
  listPullRequestReviewCommentReactions,
  parsePullRequestUpdatedAt,
  RESPOND_MARKER_MAX_PAGES,
  verifyCompletedCheckRun,
} from "@/lib/github/checks";

const ORIGINAL_FETCH = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

function comments(count: number, page: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: page * 1_000 + index,
    body: `comment ${page}-${index}`,
    user: { login: "postil-dev[bot]" },
  }));
}

describe("open pull request head listing", () => {
  const pull = { number: 41, state: "open", draft: false, head: { sha: "a".repeat(40) } };
  const nextUrl = "https://api.github.com/repos/octo/repo/pulls?state=open&per_page=100&sort=created&direction=asc&page=2";

  test("projects only head identities and preserves the caller cancellation signal", async () => {
    const signal = new AbortController().signal;
    const privateBody = crypto.randomUUID();
    const requested: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requested.push(String(input));
      expect(init?.signal).toBe(signal);
      return Response.json([{ ...pull, body: privateBody }], {
        headers: requested.length === 1 ? { link: `<${nextUrl}>; rel="next", <${nextUrl}>; rel="last"` } : {},
      });
    }) as unknown as typeof fetch;
    expect(await listOpenPullRequestHeadsPage(crypto.randomUUID(), "octo/repo", 1, signal)).toEqual({
      pullRequests: [{ number: 41, headSha: pull.head.sha, draft: false }], nextPage: 2,
    });
    expect(await listOpenPullRequestHeadsPage(crypto.randomUUID(), "octo/repo", 2, signal)).toEqual({
      pullRequests: [{ number: 41, headSha: pull.head.sha, draft: false }], nextPage: null,
    });
    expect(requested).toEqual([nextUrl.replace("page=2", "page=1"), nextUrl]);
  });

  test("accepts canonical pagination for the exact GitHub repository ID", async () => {
    const canonicalUrl = nextUrl.replace("/repos/octo/repo/", "/repositories/123456/");
    const requested: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return Response.json([pull], {
        headers: requested.length === 1 ? { link: `<${canonicalUrl}>; rel="next"` } : {},
      });
    }) as unknown as typeof fetch;
    expect(await listOpenPullRequestHeadsPage(crypto.randomUUID(), "octo/repo", 1, undefined, "123456"))
      .toEqual({ pullRequests: [{ number: 41, headSha: pull.head.sha, draft: false }], nextPage: 2 });
    await listOpenPullRequestHeadsPage(crypto.randomUUID(), "octo/repo", 2, undefined, "123456");
    expect(requested).toEqual([nextUrl.replace("page=2", "page=1"), nextUrl]);

    for (const repositoryId of [undefined, "999999"]) {
      globalThis.fetch = (async () => Response.json([pull], {
        headers: { link: `<${canonicalUrl}>; rel="next"` },
      })) as unknown as typeof fetch;
      await expect(listOpenPullRequestHeadsPage(crypto.randomUUID(), "octo/repo", 1, undefined, repositoryId))
        .rejects.toThrow("pagination changed its endpoint");
    }
  });

  test("rejects malformed list shapes, PR numbers, states, head identities and draft flags", async () => {
    for (const value of [{}, null, [null], [{ ...pull, number: 0 }], [{ ...pull, number: 1.5 }],
      [{ ...pull, number: "41" }], [{ ...pull, state: "closed" }], [{ ...pull, draft: undefined }],
      [{ ...pull, draft: "false" }], [{ ...pull, head: null }], [{ ...pull, head: { sha: "invalid" } }],
      Array.from({ length: 101 }, () => pull)]) {
      globalThis.fetch = (async () => Response.json(value)) as unknown as typeof fetch;
      await expect(listOpenPullRequestHeadsPage(crypto.randomUUID(), "octo/repo", 1)).rejects.toThrow();
    }
  });

  test("rejects foreign endpoints, changed filters, duplicate links and nonadvancing pages without following them", async () => {
    const next = (url: string) => `<${url}>; rel="next"`;
    for (const link of [
      next(nextUrl.replace("api.github.com", "other.example.test")),
      next(nextUrl.replace("octo/repo", "octo/other")),
      next(nextUrl.replace("state=open", "state=all")),
      next(`${nextUrl}&page=2`), next(`${nextUrl}&extra=1`), next(`${nextUrl}#fragment`),
      next(nextUrl.replace("page=2", "page=1")), next(nextUrl.replace("page=2", "page=3")),
      `${next(nextUrl)}, ${next(nextUrl)}`, "malformed", "",
    ]) {
      let calls = 0;
      globalThis.fetch = (async () => {
        calls += 1;
        return Response.json([pull], { headers: { link } });
      }) as unknown as typeof fetch;
      await expect(listOpenPullRequestHeadsPage(crypto.randomUUID(), "octo/repo", 1)).rejects.toThrow();
      expect(calls).toBe(1);
    }
  });

  test("an empty complete listing is valid but HTTP errors and an empty continuing page are unknown", async () => {
    globalThis.fetch = (async () => Response.json([])) as unknown as typeof fetch;
    expect(await listOpenPullRequestHeadsPage(crypto.randomUUID(), "octo/repo", 1)).toEqual({
      pullRequests: [], nextPage: null,
    });
    for (const status of [401, 403, 404, 429, 500]) {
      globalThis.fetch = (async () => new Response(null, { status })) as unknown as typeof fetch;
      await expect(listOpenPullRequestHeadsPage(crypto.randomUUID(), "octo/repo", 1)).rejects.toThrow();
    }
    globalThis.fetch = (async () => Response.json([], { headers: { link: `<${nextUrl}>; rel="next"` } })) as unknown as typeof fetch;
    await expect(listOpenPullRequestHeadsPage(crypto.randomUUID(), "octo/repo", 1)).rejects.toThrow();
  });
});

describe("review request reactions", () => {
  test("uses the comment-kind endpoint and recognizes GitHub idempotency", async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    globalThis.fetch = (async (input, init) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(JSON.stringify({ id: 1 }), {
        status: requests.length === 1 ? 201 : 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    await expect(
      addCommentReaction("token", "octo/repo", 41, "issue_comment", "eyes"),
    ).resolves.toBe("created");
    await expect(
      addCommentReaction(
        "token",
        "octo/repo",
        42,
        "pull_request_review_comment",
        "eyes",
      ),
    ).resolves.toBe("already_exists");
    expect(requests).toEqual([
      {
        url: expect.stringContaining("/repos/octo/repo/issues/comments/41/reactions"),
        body: { content: "eyes" },
      },
      {
        url: expect.stringContaining("/repos/octo/repo/pulls/comments/42/reactions"),
        body: { content: "eyes" },
      },
    ]);
  });

  test("treats a deleted source comment as reconciled", async () => {
    globalThis.fetch = Object.assign(
      async () => new Response("missing", { status: 404 }),
      { preconnect: ORIGINAL_FETCH.preconnect },
    ) as typeof fetch;

    await expect(
      addCommentReaction("token", "octo/repo", 41, "issue_comment", "eyes"),
    ).resolves.toBe("missing");
  });
});

describe("pull-request review conversations", () => {
  test("loads bounded reaction pages with validated immutable identities", async () => {
    const requestedPages: Array<{ content: string | null; page: number }> = [];
    globalThis.fetch = (async (input) => {
      const url = new URL(String(input));
      const page = Number(url.searchParams.get("page"));
      const content = url.searchParams.get("content");
      requestedPages.push({ content, page });
      const count = content === "+1" && page === 1 ? 100 : 1;
      return Response.json(Array.from({ length: count }, (_, index) => ({
        id: (content === "+1" ? 1_000 : 2_000) + page * 100 + index,
        content,
        created_at: "2026-08-24T12:34:56Z",
        user: {
          id: 500 + index,
          login: index === 0 && content === "-1" ? "dependabot[bot]" : `reviewer-${index}`,
          type: index === 0 && content === "-1" ? "Bot" : "User",
        },
      })));
    }) as typeof fetch;

    const reactions = await listPullRequestReviewCommentReactions(
      "token",
      "octo/repo",
      41,
    );
    expect(requestedPages).toEqual([
      { content: "+1", page: 1 },
      { content: "+1", page: 2 },
      { content: "-1", page: 1 },
    ]);
    expect(reactions).toHaveLength(102);
    expect(reactions[0]).toMatchObject({
      id: 1_100,
      content: "+1",
      user: { id: 500, login: "reviewer-0", type: "User" },
    });
    expect(reactions[0]!.createdAt).toEqual(new Date("2026-08-24T12:34:56Z"));
    expect(reactions.at(-1)).toMatchObject({
      content: "-1",
      user: { login: "dependabot[bot]", type: "Bot" },
    });
  });

  test("returns a bounded prefix when every reaction page is full", async () => {
    const requestedPages: Array<{ content: string | null; page: number }> = [];
    globalThis.fetch = (async (input) => {
      const url = new URL(String(input));
      const content = url.searchParams.get("content");
      const page = Number(url.searchParams.get("page"));
      requestedPages.push({ content, page });
      return Response.json(Array.from({ length: 100 }, (_, index) => ({
        id: (content === "+1" ? 1_000_000 : 2_000_000) + page * 100 + index,
        content,
        created_at: "2026-08-24T12:34:56Z",
        user: { id: 10_000 + page * 100 + index, login: `reviewer-${page}-${index}`, type: "User" },
      })));
    }) as typeof fetch;

    const reactions = await listPullRequestReviewCommentReactions(
      "token",
      "octo/repo",
      41,
    );

    expect(reactions).toHaveLength(1_000);
    expect(requestedPages).toHaveLength(10);
    expect(requestedPages.at(-1)).toEqual({ content: "-1", page: 5 });
  });

  test("rejects an unrelated reaction returned despite the server content filter", async () => {
    globalThis.fetch = Object.assign(
      async () => Response.json([{
        id: 1,
        content: "unsupported",
        created_at: "2026-08-24T12:34:56Z",
        user: { id: 2, login: "reviewer", type: "User" },
      }]),
      { preconnect: ORIGINAL_FETCH.preconnect },
    ) as typeof fetch;

    await expect(
      listPullRequestReviewCommentReactions("token", "octo/repo", 41),
    ).rejects.toThrow("GitHub review comment reactions response is malformed");
  });

  test("loads a bounded root identity and posts a thread reply", async () => {
    const requests: Array<{ url: string; method: string; body?: unknown }> = [];
    globalThis.fetch = (async (input, init) => {
      requests.push({
        url: String(input),
        method: init?.method ?? "GET",
        ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
      });
      if ((init?.method ?? "GET") === "GET") {
        return Response.json({
          id: 41,
          body: "Could this return earlier?",
          user: { login: "postil-dev[bot]" },
        });
      }
      return Response.json({ id: 42 });
    }) as typeof fetch;

    await expect(
      getPullRequestReviewComment("token", "octo/repo", 41),
    ).resolves.toMatchObject({ id: 41, userLogin: "postil-dev[bot]" });
    const { postPullRequestReviewCommentReply } = await import("@/lib/github/checks");
    await expect(
      postPullRequestReviewCommentReply("token", "octo/repo", 7, 41, "Because."),
    ).resolves.toBe(42);
    expect(requests[1]).toMatchObject({
      url: expect.stringContaining("/repos/octo/repo/pulls/7/comments/41/replies"),
      method: "POST",
      body: { body: "Because." },
    });
  });

  test("ignores a forged marker from a non-App author", async () => {
    globalThis.fetch = Object.assign(
      async () =>
        Response.json([
          {
            id: 7,
            body: "<!-- postil-respond:marker -->",
            user: { login: "mallory" },
          },
        ]),
      { preconnect: ORIGINAL_FETCH.preconnect },
    ) as typeof fetch;

    await expect(
      findPullRequestReviewCommentByMarker(
        "token",
        "octo/repo",
        7,
        "<!-- postil-respond:marker -->",
        new Date("2026-07-13T00:00:00.000Z"),
      ),
    ).resolves.toBeNull();
  });
});

describe("respond delivery marker lookup", () => {
  test("finds a marker after the first 100 issue comments", async () => {
    const requestedPages: number[] = [];
    globalThis.fetch = (async (input) => {
      const url = new URL(String(input));
      const page = Number(url.searchParams.get("page"));
      requestedPages.push(page);
      const body = comments(page === 1 ? 100 : 4, page);
      if (page === 2) body[2]!.body += " <!-- postil-respond-job:42 -->";
      return Response.json(body);
    }) as typeof fetch;

    const found = await findIssueCommentByMarker(
      "token",
      "postil-dev/postil",
      7,
      "<!-- postil-respond-job:42 -->",
      new Date("2026-07-13T00:00:00.000Z"),
    );

    expect(found).toBe(2_002);
    expect(requestedPages).toEqual([1, 2]);
  });

  test("fails closed after the bounded search window is full", async () => {
    const requestedPages: number[] = [];
    globalThis.fetch = (async (input) => {
      const url = new URL(String(input));
      const page = Number(url.searchParams.get("page"));
      requestedPages.push(page);
      return Response.json(comments(100, page));
    }) as typeof fetch;

    const lookup = findIssueCommentByMarker(
      "token",
      "postil-dev/postil",
      7,
      "<!-- postil-respond-job:missing -->",
      new Date("2026-07-13T00:00:00.000Z"),
    );

    await expect(lookup).rejects.toThrow("marker search is inconclusive");
    expect(requestedPages).toHaveLength(RESPOND_MARKER_MAX_PAGES);
    expect(requestedPages.at(-1)).toBe(RESPOND_MARKER_MAX_PAGES);
  });

  test("returns null when a short page proves the search is exhausted", async () => {
    globalThis.fetch = (async (_input) =>
      Response.json(comments(3, 1))) as typeof fetch;

    const found = await findIssueCommentByMarker(
      "token",
      "postil-dev/postil",
      7,
      "<!-- postil-respond-job:missing -->",
      new Date("2026-07-13T00:00:00.000Z"),
    );

    expect(found).toBeNull();
  });
});

describe("pull-request review context", () => {
  test("classifies update timestamps without collapsing malformed input into missing", () => {
    expect(parsePullRequestUpdatedAt(undefined)).toEqual({ kind: "missing" });
    expect(parsePullRequestUpdatedAt(null)).toEqual({ kind: "malformed" });
    expect(parsePullRequestUpdatedAt("not-a-timestamp")).toEqual({
      kind: "malformed",
    });
    for (const looseDate of ["08/24/2026", "2026-08-24", "0"]) {
      expect(parsePullRequestUpdatedAt(looseDate)).toEqual({ kind: "malformed" });
    }
    expect(parsePullRequestUpdatedAt("2026-02-29T12:34:56Z")).toEqual({
      kind: "malformed",
    });
    expect(parsePullRequestUpdatedAt("2024-02-29T12:34:56Z")).toEqual({
      kind: "valid",
      seconds: 1_709_210_096,
    });
    expect(parsePullRequestUpdatedAt("2026-08-24T12:34:56.999Z")).toEqual(
      parsePullRequestUpdatedAt("2026-08-24T12:34:56Z"),
    );
  });

  test("orders valid timestamps by parsed seconds and fails closed otherwise", () => {
    expect(
      comparePullRequestSnapshotTimes(
        "2026-08-24T12:34:57Z",
        "2026-08-24T12:34:56Z",
      ),
    ).toBe("event_newer");
    expect(
      comparePullRequestSnapshotTimes(
        "2026-08-24T12:34:55Z",
        "2026-08-24T12:34:56Z",
      ),
    ).toBe("live_newer");
    expect(
      comparePullRequestSnapshotTimes(
        "2026-08-24T12:34:56.100Z",
        "2026-08-24T12:34:56.900Z",
      ),
    ).toBe("equal");
    expect(comparePullRequestSnapshotTimes(undefined, "2026-08-24T12:34:56Z")).toBe(
      "unknown",
    );
    expect(
      comparePullRequestSnapshotTimes("not-a-timestamp", "2026-08-24T12:34:56Z"),
    ).toBe("unknown");
    expect(
      comparePullRequestSnapshotTimes("08/24/2026", "2026-08-24T12:34:56Z"),
    ).toBe("unknown");
    expect(
      comparePullRequestSnapshotTimes("2026-08-24T12:34:56Z", "2026-08-24"),
    ).toBe("unknown");
  });

  test("confirms closure only with explicit state and both status flags", async () => {
    const closed = { state: "closed", merged: false, draft: false };
    for (const [snapshot, confirmed] of [
      [closed, true],
      [{ ...closed, merged: true }, true],
      [{ ...closed, state: "open" }, false],
      [{ ...closed, state: "unknown" }, false],
      [{ ...closed, state: undefined }, false],
      [{ ...closed, merged: undefined }, false],
      [{ ...closed, draft: undefined }, false],
    ] as const) {
      globalThis.fetch = (async (_input) =>
        Response.json({ ...snapshot, head: { sha: "head" }, base: { sha: "base" } })) as typeof fetch;
      const context = await getPullRequestReviewContext("token", "octo/repo", 7);
      expect(context.confirmedClosed === true).toBe(confirmed);
    }
  });

  test("loads immutable refs and optional author identity", async () => {
    globalThis.fetch = (async (_input) =>
      Response.json({
        state: "open",
        merged: false,
        draft: false,
        updated_at: "2026-08-24T12:34:56Z",
        head: { sha: "head-sha" },
        base: { sha: "base-sha" },
        user: { id: 42, login: "octocat" },
      })) as typeof fetch;

    await expect(
      getPullRequestReviewContext("token", "octo/repo", 7),
    ).resolves.toEqual({
      open: true,
      merged: false,
      headSha: "head-sha",
      baseSha: "base-sha",
      draft: false,
      updatedAt: "2026-08-24T12:34:56Z",
      authorGithubId: 42,
      authorLogin: "octocat",
    });
  });

  for (const updatedAt of [undefined, "not-a-timestamp"] as const) {
    test(`omits a ${updatedAt === undefined ? "missing" : "malformed"} update timestamp`, async () => {
      globalThis.fetch = (async (_input) =>
        Response.json({
          state: "open",
          merged: false,
          draft: false,
          head: { sha: "head-sha" },
          base: { sha: "base-sha" },
          ...(updatedAt === undefined ? {} : { updated_at: updatedAt }),
        })) as typeof fetch;

      await expect(
        getPullRequestReviewContext("token", "octo/repo", 7),
      ).resolves.toEqual({
        open: true,
        merged: false,
        headSha: "head-sha",
        baseSha: "base-sha",
        draft: false,
      });
    });
  }

  test("normalizes only a complete bounded author identity", async () => {
    globalThis.fetch = (async (_input) =>
      Response.json({
        state: "open",
        merged: false,
        draft: false,
        head: { sha: "head-sha" },
        base: { sha: "base-sha" },
        user: { id: 0, login: "   " },
      })) as typeof fetch;

    await expect(
      getPullRequestReviewContext("token", "octo/repo", 7),
    ).resolves.toEqual({
      open: true,
      merged: false,
      headSha: "head-sha",
      baseSha: "base-sha",
      draft: false,
    });

    globalThis.fetch = (async (_input) =>
      Response.json({
        state: "open",
        merged: false,
        draft: false,
        head: { sha: "head-sha" },
        base: { sha: "base-sha" },
        user: { id: 42, login: ` ${"a".repeat(101)} ` },
      })) as typeof fetch;

    await expect(
      getPullRequestReviewContext("token", "octo/repo", 7),
    ).resolves.toEqual({
      open: true,
      merged: false,
      headSha: "head-sha",
      baseSha: "base-sha",
      draft: false,
      authorGithubId: 42,
    });
  });

  test("fails closed when either immutable ref is absent", async () => {
    globalThis.fetch = (async (_input) =>
      Response.json({ head: { sha: "head-sha" }, base: {} })) as typeof fetch;

    await expect(
      getPullRequestReviewContext("token", "octo/repo", 7),
    ).rejects.toThrow("incomplete refs");
  });
});

describe("check-run creation", () => {
  test("a pre-cancelled create makes no GitHub requests or ambiguous cleanup", async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    globalThis.fetch = (async (_input): Promise<Response> => {
      calls++;
      throw controller.signal.reason;
    }) as typeof fetch;
    await expect(createCheckRun("token", "octo/repo", "postil/review", "head", {
      signal: controller.signal, externalId: "postil:r:review",
    })).rejects.toBe(controller.signal.reason);
    expect(calls).toBe(0);
  });

  for (const [creation, lookup, expected] of [
    [503, 200, "create=http_503 lookup=no_match"],
    [502, 403, "create=http_502 lookup=http_403"],
    [201, 200, "create=invalid_response lookup=no_match"],
    [0, 200, "create=transport lookup=no_match"],
    [0, 0, "create=transport lookup=invalid_response"],
  ] as const) {
    test(`keeps safe evidence for ambiguous check creation ${expected}`, async () => {
      const methods: string[] = [];
      globalThis.fetch = (async (_input, init) => {
        methods.push(String(init?.method));
        if (init?.method === "POST") {
          if (creation === 0) throw new TypeError("private");
          return Response.json({ message: "private" }, { status: creation });
        }
        if (!lookup) return Response.json({ private: true });
        return Response.json({ total_count: 0, check_runs: [], message: "private" }, { status: lookup });
      }) as typeof fetch;
      const error = await createCheckRun("token", "octo/repo", "postil/review", "head", {
        externalId: "postil:r:review",
      }).catch((err) => err);
      expect(error).toBeInstanceOf(AmbiguousCheckRunCreationError);
      expect(error.message).toContain(expected);
      expect(error.message).not.toContain("private");
      expect(methods).toEqual(["POST", "GET"]);
    });
  }

  test("incomplete listings cannot establish absence", async () => {
    globalThis.fetch = (async (_input) => Response.json({ total_count: 1, check_runs: [] })) as typeof fetch;
    await expect(findCheckRunByExternalId("token", "octo/repo", "head", "postil/review", "postil:r:review"))
      .rejects.toThrow("incomplete");
  });

  test("publishes the exact review URL with the initial gate", async () => {
    let body: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_input, init) => {
      body = JSON.parse(String(init?.body));
      return Response.json({ id: 42 });
    }) as typeof fetch;

    await createCheckRun("token", "octo/repo", "postil/gate", "head-sha", {
      externalId: "postil:run:gate",
      detailsUrl: "https://postil.dev/orgs/octo/runs/run",
    });

    expect(body).toMatchObject({
      name: "postil/gate",
      head_sha: "head-sha",
      external_id: "postil:run:gate",
      details_url: "https://postil.dev/orgs/octo/runs/run",
    });
  });

  test("reconciles a request cancelled during the POST", async () => {
    const controller = new AbortController();
    const requestSignals: AbortSignal[] = [];
    globalThis.fetch = (async (_input, init) => {
      const requestSignal = init?.signal as AbortSignal | undefined;
      if (requestSignal) requestSignals.push(requestSignal);
      controller.abort();
      if (requestSignal?.aborted) throw requestSignal.reason;
      return Response.json({ id: 1 });
    }) as typeof fetch;

    await expect(
      createCheckRun("token", "octo/repo", "postil/review", "head-sha", {
        signal: controller.signal,
        externalId: "postil:run:review",
      }),
    ).rejects.toBeDefined();
    expect(requestSignals[0]?.aborted).toBe(true);
    expect(requestSignals[1]?.aborted).toBe(false);
  });

  test("reconciles an ambiguous create by external id", async () => {
    const requests: string[] = [];
    globalThis.fetch = (async (input, init) => {
      requests.push(`${init?.method ?? "GET"} ${String(input)}`);
      if (init?.method === "POST") throw new TypeError("connection reset");
      return Response.json({
        total_count: 1,
        check_runs: [
          { id: 42, name: "postil/review", external_id: "postil:run:review" },
        ],
      });
    }) as typeof fetch;

    await expect(
      createCheckRun("token", "octo/repo", "postil/review", "head-sha", {
        externalId: "postil:run:review",
      }),
    ).resolves.toBe(42);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain("/commits/head-sha/check-runs?");
  });

  test("finds a check run by its stable external id", async () => {
    globalThis.fetch = (async (_input, _init) =>
      Response.json({
        total_count: 2,
        check_runs: [
          { id: 1, name: "postil/review", external_id: "another-run" },
          { id: 2, name: "postil/review", external_id: "postil:run:review" },
        ],
      })) as typeof fetch;

    await expect(
      findCheckRunByExternalId(
        "token",
        "octo/repo",
        "head-sha",
        "postil/review",
        "postil:run:review",
      ),
    ).resolves.toBe(2);
  });
});

describe("check-run publication verification", () => {
  const expected = {
    id: 42,
    name: "postil/review",
    externalId: "postil:run:review",
    headSha: "head-sha",
    conclusion: "success" as const,
  };

  test("accepts only the exact completed check-run verdict", async () => {
    globalThis.fetch = (async (_input) =>
      Response.json({
        id: 42,
        name: "postil/review",
        external_id: "postil:run:review",
        head_sha: "head-sha",
        status: "completed",
        conclusion: "success",
        output: {
          title: "Review complete",
          summary: "The review completed.",
        },
      })) as typeof fetch;

    await expect(
      verifyCompletedCheckRun("token", "octo/repo", expected),
    ).resolves.toBeUndefined();
  });

  test("rechecks a CLI advisory verdict after GitHub catches up", async () => {
    const reads: number[] = [];
    globalThis.fetch = (async (_input, init) => {
      expect(init?.method).toBe("GET");
      reads.push(performance.now());
      const done = reads.at(-1)! - reads[0]! >= 1_000;
      return Response.json({
        id: expected.id,
        name: expected.name,
        external_id: expected.externalId,
        head_sha: expected.headSha,
        status: done ? "completed" : "in_progress",
        conclusion: done ? expected.conclusion : null,
        output: done ? { title: "Review", summary: "Ready" } : null,
      });
    }) as typeof fetch;

    await verifyCompletedCheckRun("token", "octo/repo", {
      ...expected,
      requireOutput: true,
    });
    expect(reads).toHaveLength(2);
  });

  test("cancelling the advisory recheck stops the delayed read", async () => {
    const controller = new AbortController();
    let reads = 0;
    globalThis.fetch = (async (_input) => {
      reads++;
      setTimeout(() => controller.abort(), 10);
      return Response.json({
        id: expected.id,
        name: expected.name,
        external_id: expected.externalId,
        head_sha: expected.headSha,
        status: "in_progress",
      });
    }) as typeof fetch;

    await expect(
      verifyCompletedCheckRun("token", "octo/repo", {
        ...expected,
        requireOutput: true,
      }, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(reads).toBe(1);
  });

  test("rejects pending and partial publication", async () => {
    globalThis.fetch = (async (_input) =>
      Response.json({
        id: 42,
        name: "postil/review",
        external_id: "postil:run:review",
        head_sha: "head-sha",
        status: "in_progress",
        conclusion: null,
      })) as typeof fetch;

    await expect(
      verifyCompletedCheckRun("token", "octo/repo", expected),
    ).rejects.toThrow("is not completed");

    globalThis.fetch = (async (_input) =>
      Response.json({
        id: 42,
        name: "postil/review",
        external_id: "postil:run:review",
        head_sha: "head-sha",
        status: "completed",
        conclusion: null,
      })) as typeof fetch;

    await expect(
      verifyCompletedCheckRun("token", "octo/repo", expected),
    ).rejects.toThrow("expected success");
  });

  test("rejects a terminal verdict with no published output when required", async () => {
    globalThis.fetch = (async (_input) =>
      Response.json({
        id: 42,
        name: "postil/review",
        external_id: "postil:run:review",
        head_sha: "head-sha",
        status: "completed",
        conclusion: "success",
        output: { title: "", summary: "" },
      })) as typeof fetch;

    await expect(
      verifyCompletedCheckRun("token", "octo/repo", {
        ...expected,
        requireOutput: true,
      }),
    ).rejects.toThrow("has no published output");
  });

  test("rejects mismatched check identity and verdict", async () => {
    globalThis.fetch = (async (_input) =>
      Response.json({
        id: 42,
        name: "postil/gate",
        external_id: "postil:another:gate",
        head_sha: "another-head",
        status: "completed",
        conclusion: "failure",
      })) as typeof fetch;

    await expect(
      verifyCompletedCheckRun("token", "octo/repo", expected),
    ).rejects.toThrow("does not match its review identity");

    globalThis.fetch = (async (_input) =>
      Response.json({
        id: 42,
        name: "postil/review",
        external_id: "postil:run:review",
        head_sha: "head-sha",
        status: "completed",
        conclusion: "failure",
      })) as typeof fetch;

    await expect(
      verifyCompletedCheckRun("token", "octo/repo", expected),
    ).rejects.toThrow("expected success");
  });

  test("cleanup is idempotent after the exact verdict is terminal", async () => {
    const methods: string[] = [];
    globalThis.fetch = (async (_input, init) => {
      methods.push(init?.method ?? "GET");
      return Response.json({
        id: 42,
        name: "postil/review",
        external_id: "postil:run:review",
        head_sha: "head-sha",
        status: "completed",
        conclusion: "success",
        output: {
          title: "Review complete",
          summary: "The review completed.",
        },
      });
    }) as typeof fetch;

    await completeExpectedCheckRun(
      "token",
      "octo/repo",
      expected,
      "Review complete",
      "The review completed.",
    );

    expect(methods).toEqual(["GET"]);
  });

  test("cleanup replaces a stale output even when the conclusion already matches", async () => {
    const methods: string[] = [];
    let patched = false;
    globalThis.fetch = (async (_input, init) => {
      const method = init?.method ?? "GET";
      methods.push(method);
      if (method === "PATCH") {
        patched = true;
        return new Response(null, { status: 200 });
      }
      return Response.json({
        id: 42,
        name: "postil/review",
        external_id: "postil:run:review",
        head_sha: "head-sha",
        status: "completed",
        conclusion: "success",
        output: patched
          ? {
              title: "Review publication incomplete",
              summary: "This run is not a published review verdict.",
            }
          : {
              title: "Review complete",
              summary: "A review verdict exists.",
            },
      });
    }) as typeof fetch;

    await completeExpectedCheckRun(
      "token",
      "octo/repo",
      expected,
      "Review publication incomplete",
      "This run is not a published review verdict.",
    );

    expect(methods).toEqual(["GET", "PATCH", "GET"]);
  });

  test("cleanup replaces a generic details URL even when the verdict is terminal", async () => {
    const methods: string[] = [];
    const patchBodies: Array<Record<string, unknown>> = [];
    let detailsUrl = "https://postil.dev";
    globalThis.fetch = (async (_input, init) => {
      const method = init?.method ?? "GET";
      methods.push(method);
      if (method === "PATCH") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        patchBodies.push(body);
        detailsUrl = String(body.details_url);
        return new Response(null, { status: 200 });
      }
      return Response.json({
        id: 42,
        name: "postil/review",
        external_id: "postil:run:review",
        head_sha: "head-sha",
        status: "completed",
        conclusion: "success",
        details_url: detailsUrl,
        output: {
          title: "Review complete",
          summary: "The review completed.",
        },
      });
    }) as typeof fetch;

    await completeExpectedCheckRun(
      "token",
      "octo/repo",
      {
        ...expected,
        detailsUrl: "https://postil.dev/orgs/octo/runs/run",
      },
      "Review complete",
      "The review completed.",
    );

    expect(methods).toEqual(["GET", "PATCH", "GET"]);
    expect(patchBodies[0]?.details_url).toBe(
      "https://postil.dev/orgs/octo/runs/run",
    );
  });

  test("cleanup verifies identity before and terminal state after its patch", async () => {
    const methods: string[] = [];
    let patched = false;
    globalThis.fetch = (async (_input, init) => {
      const method = init?.method ?? "GET";
      methods.push(method);
      if (method === "PATCH") {
        patched = true;
        return new Response(null, { status: 200 });
      }
      return Response.json({
        id: 42,
        name: "postil/review",
        external_id: "postil:run:review",
        head_sha: "head-sha",
        status: patched ? "completed" : "in_progress",
        conclusion: patched ? "success" : null,
        output: patched
          ? {
              title: "Review complete",
              summary: "The review completed.",
            }
          : null,
      });
    }) as typeof fetch;

    await completeExpectedCheckRun(
      "token",
      "octo/repo",
      expected,
      "Review complete",
      "The review completed.",
    );

    expect(methods).toEqual(["GET", "PATCH", "GET"]);
  });

  for (const [scenario, failure, advisory = false] of [
    ["converges", null],
    ["converges", null, true],
    ["queued", null, true],
    ["still pending", "is not completed", true],
    ["different head", "identity", true],
    ["queued", null],
    ["still pending", "is not completed"],
    ["wrong initial head", "identity"],
    ["different head", "identity"],
    ["wrong output", "expected output"],
    ["aborted", "lease expired"],
  ] as const) {
    test(`${advisory ? "advisory" : "gate"} verification after a stale read: ${scenario}`, async () => {
      const methods: string[] = [];
      const signals: Array<AbortSignal | null | undefined> = [];
      const controller = new AbortController();
      const check = advisory
        ? { ...expected, conclusion: "failure" as const }
        : { ...expected, name: "postil/gate", externalId: "postil:run:gate" };
      let firstRead = 0;
      globalThis.fetch = (async (_input, init) => {
        methods.push(init?.method ?? "GET");
        signals.push(init?.signal);
        if (init?.method === "PATCH") return new Response(null, { status: 200 });
        const secondRead = methods.length === 4;
        if (methods.length === 3) firstRead = performance.now();
        const done = secondRead && scenario !== "still pending" &&
          performance.now() - firstRead >= 1_000;
        const wrongHead =
          (methods.length === 3 && scenario === "wrong initial head") ||
          (secondRead && scenario === "different head");
        if (methods.length === 3 && scenario === "aborted") {
          controller.abort(new Error("lease expired"));
        }
        return Response.json({
          id: check.id,
          name: check.name,
          external_id: check.externalId,
          head_sha: wrongHead ? "other" : check.headSha,
          status: done ? "completed" : scenario === "queued" ? "queued" : "in_progress",
          conclusion: done ? check.conclusion : null,
          output: done
            ? { title: "Check", summary: scenario === "wrong output" ? "Old" : "Ready" }
            : null,
        });
      }) as typeof fetch;

      const result = completeExpectedCheckRun(
        "token", "octo/repo", check, "Check", "Ready", controller.signal,
      );
      if (failure) await expect(result).rejects.toThrow(failure);
      else await result;
      if (scenario === "aborted" || scenario === "wrong initial head") {
        expect(methods).toEqual(["GET", "PATCH", "GET"]);
      } else {
        expect(methods).toEqual(["GET", "PATCH", "GET", "GET"]);
        expect(signals[2]).toBeDefined();
        expect(signals[3]).toBe(signals[2]);
      }
    });
  }

  test("cleanup rejects a patch whose terminal output remains stale", async () => {
    let patched = false;
    globalThis.fetch = (async (_input, init) => {
      if ((init?.method ?? "GET") === "PATCH") {
        patched = true;
        return new Response(null, { status: 200 });
      }
      return Response.json({
        id: 42,
        name: "postil/review",
        external_id: "postil:run:review",
        head_sha: "head-sha",
        status: patched ? "completed" : "in_progress",
        conclusion: patched ? "success" : null,
        output: patched
          ? {
              title: "Review complete",
              summary: "Stale review verdict.",
            }
          : null,
      });
    }) as typeof fetch;

    await expect(
      completeExpectedCheckRun(
        "token",
        "octo/repo",
        expected,
        "Review publication incomplete",
        "This run is not a published review verdict.",
      ),
    ).rejects.toThrow("did not publish the expected output");
  });

  test("cleanup does not patch a mismatched check-run identity", async () => {
    const methods: string[] = [];
    globalThis.fetch = (async (_input, init) => {
      methods.push(init?.method ?? "GET");
      return Response.json({
        id: 42,
        name: "postil/review",
        external_id: "postil:another:review",
        head_sha: "head-sha",
        status: "in_progress",
        conclusion: null,
      });
    }) as typeof fetch;

    await expect(
      completeExpectedCheckRun(
        "token",
        "octo/repo",
        expected,
        "Review complete",
        "The review completed.",
      ),
    ).rejects.toThrow("does not match its review identity");
    expect(methods).toEqual(["GET"]);
  });
});



describe("GitHub rate-limit check creation", () => {
  for (const scenario of ["primary", "secondary", "retry-after", "permission"] as const) {
    test(`${scenario} preserves HTTP identity and never reconciles a rejected create`, async () => {
      const before = Date.now();
      const reset = Math.floor(before / 1000) + 600;
      const headers: Record<string, string> = scenario === "primary"
        ? { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }
        : scenario === "retry-after" ? { "retry-after": "180" } : {};
      const status = scenario === "secondary" || scenario === "retry-after" ? 429 : 403;
      const body = scenario === "permission" ? "Resource not accessible" : "API rate limit exceeded";
      const methods: string[] = [];
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        methods.push(init?.method ?? "GET");
        return new Response(body, { status, headers });
      }) as unknown as typeof fetch;
      const error = await createCheckRun(crypto.randomUUID(), "octo/repo", "postil/review", "a".repeat(40), {
        externalId: "postil:synthetic:review",
      }).catch((error: unknown) => error) as GitHubHttpError;
      expect(error).toBeInstanceOf(GitHubHttpError);
      expect(error.status).toBe(status);
      expect(error.message).toBe(`GitHub POST /repos/octo/repo/check-runs failed: HTTP ${status} ${body}`);
      expect(methods).toEqual(["POST"]);
      if (scenario === "permission") expect(error.retryAt).toBeUndefined();
      else {
        expect(error.retryAt).toBeInstanceOf(Date);
        const deadline = error.retryAt!.getTime();
        if (scenario === "primary") expect(deadline).toBe(reset * 1000 + 1000);
        else expect(deadline).toBeGreaterThanOrEqual(before + (scenario === "secondary" ? 60_000 : 181_000));
      }
    });
  }
});


test("GitHub rate-limit malformed reset cannot turn a known rejection into ambiguous creation", async () => {
  const methods: string[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    methods.push(init?.method ?? "GET");
    return new Response("synthetic quota rejection", { status: 403, headers: {
      "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1e100",
    } });
  }) as unknown as typeof fetch;
  const error = await createCheckRun(crypto.randomUUID(), "octo/repo", "postil/review", "a".repeat(40), {
    externalId: "postil:synthetic:review",
  }).catch((error: unknown) => error) as GitHubHttpError;
  expect(error).toBeInstanceOf(GitHubHttpError);
  expect(error.status).toBe(403);
  expect(error.retryAt).toBeUndefined();
  expect(methods).toEqual(["POST"]);
});
