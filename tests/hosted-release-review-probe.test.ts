import { once } from "node:events";
import { listenForReleaseWake } from "../src/worker/release-wake";
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { runInNewContext } from "node:vm";
import { awaitOwnedHostedReview, remoteReviewProgram } from "../scripts/probe-hosted-release-review";

const head = randomBytes(20).toString("hex");
const target = randomBytes(20).toString("hex");
const hash = randomBytes(32).toString("hex");
const publicId = "4aee0c62-44bc-4b86-824e-c03c45132345";
const input = { repository: "postil-dev/postil", pr: 7, head, checkRun: 42,
  target, version: "postil 0.9.21", hash, deadline: 1800003600 };
const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();

type Observation = {
  id: number; status: string; finished: boolean; no_error: boolean; cli_match: boolean; release_match: boolean;
  public_id: string; advisory: number; gate: number; repository?: string; head?: string;
};
const row = (id: number, changes: Partial<Observation> = {}): Observation => ({
  id, status: "completed", finished: true, no_error: true, cli_match: true, release_match: true,
  public_id: publicId, advisory: 201, gate: 202, ...changes,
});

async function simulate(attempts: readonly (readonly Observation[])[], options: {
  retry?: { failedId: number; next?: Observation };
  associations?: number; selectedHead?: string; checkHead?: string;
  checkExternalId?: string; previousCount?: number; rerunStatus?: number; advisoryConclusion?: string;
  pendingPolls?: number; executingRelease?: string; enforceExecLimit?: boolean;
} = {}) {
  let now = 1800000000000;
  let rerequests = 0;
  let output = "";
  let errors = 0;
  let tokenMints = 0;
  let observationReads = 0;
  let pendingSeen = false;
  const calls: Array<{ path: string; method: string; signal: boolean }> = [];
  const token = randomBytes(32).toString("hex");
  class Client {
    constructor(options: { options: string; query_timeout: number }) {
      expect(options.options).toContain('default_transaction_read_only=on');
      expect(options.options).toContain('statement_timeout=500ms');
      expect(options.options).toContain('lock_timeout=100ms');
      expect(options.query_timeout).toBe(500);
    }
    async connect() {}
    protectedRead = false;
    async end() { expect(this.protectedRead).toBe(false); }
    async query(query: string, args: unknown[] = []) {
      // A pooled endpoint may ignore client startup options.
      if (query.startsWith("BEGIN")) {
        expect(this.protectedRead).toBe(false);
        expect(query).toContain("BEGIN READ ONLY");
        expect(query).toContain("SET LOCAL statement_timeout=500");
        expect(query).toContain("SET LOCAL lock_timeout=100");
        this.protectedRead = true;
        return { rows: [] };
      }
      if (query === "ROLLBACK") {
        this.protectedRead = false;
        return { rows: [] };
      }
      expect(this.protectedRead).toBe(true);
      if (query.startsWith("SELECT i.github_installation_id")) return { rows: [{
        installation: 9, suspended: false, repo_id: 10, enabled: true, full_name: input.repository,
      }] };
      if (query.startsWith("SELECT v.id FROM reviews")) {
        expect(query).toContain("v.source_repo_full_name=$6");
        expect(args[5]).toBe(input.repository);
        return { rows: Array.from({ length: options.previousCount ?? 1 }, () => ({ id: 99 })) };
      }
      if (query.startsWith("SELECT COALESCE")) return { rows: [{ id: 100 }] };
      if (query.startsWith("SELECT v.id, v.public_id")) {
        expect(query).toContain("v.source_github_installation_id=$4");
        expect(query).toContain("v.source_repo_full_name=$5");
        expect(query).toContain("webhookAction");
        expect(query).toContain("v.id>$8");
        const selected = (attempts[rerequests - 1] ?? []).filter(item =>
          item.id > Number(args[7]) && (item.repository ?? input.repository) === args[4] &&
          (item.head ?? input.head) === args[2]);
        expect(query).toContain("c.receipt_id=v.origin_claim_receipt_id");
        expect(query).toContain("j.id=c.job_id");
        expect(query).toContain("j.status IN ('queued','running')) AS job_active");
        const retry = options.retry;
        const pending = retry && selected.some(item => item.id === retry.failedId);
        if (pending && pendingSeen && retry.next) selected.push(retry.next);
        if (pending) pendingSeen = true;
        observationReads++;
        return { rows: selected.map(item => ({ ...item,
          job_active: pending && item.id === retry.failedId && selected.length === 1,
          cli_match: item.cli_match && args[5] === "postil CLI version 0.9.21",
          release_match: item.release_match && args[8] === `postil worker release ${target}` &&
            query.includes("l.seq=1 AND l.line=$9"),
          ...(observationReads <= (options.pendingPolls ?? 0)
            ? { status: "running", finished: false } : {}),
        })) };
      }
      throw Error("unexpected SQL");
    }
  }
  const fetch = async (url: string, request: { method?: string; signal?: AbortSignal }) => {
    const path = new URL(url).pathname;
    const method = request.method ?? "GET";
    calls.push({ path, method, signal: request.signal instanceof AbortSignal });
    let body: unknown;
    let status = 200;
    if (path === "/app") body = { id: 11 };
    else if (path.endsWith("/access_tokens")) { tokenMints++; body = { token }; }
    else if (path === "/repos/postil-dev/postil") body = { id: 10, full_name: input.repository };
    else if (path.endsWith("/pulls/7")) body = { number: 7, state: "open", head: { sha: head }, base: { repo: { id: 10 } } };
    else if (path.endsWith("/check-runs/42")) body = {
      id: 42, head_sha: options.selectedHead ?? head, app: { id: 11 }, name: "postil/review",
      pull_requests: Array.from({ length: options.associations ?? 1 }, () => ({ number: 7, head: { sha: head } })),
    };
    else if (path.endsWith("/rerequest")) { rerequests++; status = options.rerunStatus ?? 201; body = {}; }
    else if (path.endsWith("/check-runs/201") || path.endsWith("/check-runs/202")) {
      const gate = path.endsWith("202");
      body = { id: gate ? 202 : 201, name: gate ? "postil/gate" : "postil/review",
        head_sha: options.checkHead ?? head, app: { id: 11 }, status: "completed",
        external_id: options.checkExternalId ?? `postil:${publicId}:${gate ? "gate" : "review"}`,
        conclusion: gate ? "failure" : options.advisoryConclusion ?? "success" };
    } else throw Error(`unexpected GitHub path ${path}`);
    return { status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body) };
  };
  const process = {
    argv: ["bun", Buffer.from(JSON.stringify(input)).toString("base64")],
    env: { DATABASE_URL: randomBytes(24).toString("hex"), GITHUB_APP_ID: "11", GITHUB_APP_PRIVATE_KEY: privateKey,
      POSTIL_RELEASE_SHA: options.executingRelease ?? target },
    stdout: { write: (value: string) => { output += value; } },
    exit: () => { errors++; },
  };
  let remoteSleeps = 0;
  const remoteDurations: number[] = [];
  try {
    const receipt = await awaitOwnedHostedReview(input, async observation => {
      let observed = "";
      const started = now;
      await runInNewContext(remoteReviewProgram, {
        require: (name: string) => name === "pg" ? { Client } : require(name),
        Buffer, process: { ...process,
          argv: ["bun", Buffer.from(JSON.stringify(observation)).toString("base64")],
          stdout: { write: (value: string) => { observed += value; } },
        }, fetch, AbortSignal,
        Date: class { static now() { return now; } },
        Bun: { sleep: async (milliseconds: number) => {
          remoteSleeps++;
          now += milliseconds + 60000;
          if (options.enforceExecLimit) throw Error("Fly exec exceeded its 60-second transport limit");
        } },
        console: { error: () => { errors++; } },
      });
      remoteDurations.push(now - started);
      return JSON.parse(observed);
    }, { now: () => now, sleep: async milliseconds => { now += milliseconds + (options.retry ? 10000 : 60000); } });
    output = JSON.stringify(receipt);
  } catch { errors++; }
  return { output, errors, rerequests, tokenMints, calls, remoteSleeps, remoteDurations, elapsed: now - 1800000000000 };
}

describe("owned hosted release review probe", () => {
  test.skipIf(process.platform !== "linux")("only a successful rerun wakes an idle target, never authorizes a source review", async () => {
    const idle = listenForReleaseWake(target);
    try {
      await once(idle.server, "listening");
      const rejected = idle.wait(100);
      expect((await simulate([[row(101)]], { rerunStatus: 403 })).rerequests).toBe(1);
      expect(await rejected).toBe(false);

      const first = idle.wait(1000);
      const result = await simulate([[row(101, { release_match: false })], [row(102)]]);
      expect(await first).toBe(true);
      expect(result.rerequests).toBe(2);
      expect(JSON.parse(result.output).reviewId).toBe(102);
      // The second hint arrived while busy. Do not bank it for later work.
      expect(await idle.wait(25)).toBe(false);
    } finally {
      idle.close();
    }
  });

  test("matches the worker's actual version log and both terminal check IDs from that attempt", async () => {
    const accepted = await simulate([[row(101)]]);
    expect(accepted.errors).toBe(0);
    expect(accepted.rerequests).toBe(1);
    expect(JSON.parse(accepted.output)).toMatchObject({ target, version: input.version, hash,
      repository: input.repository, pr: input.pr, head, reviewId: 101,
      advisoryCheckRunId: 201, gateCheckRunId: 202 });
    expect(accepted.calls.every(call => call.signal)).toBe(true);
  });

  test("a running target review may finish after three minutes within the total acceptance bound", async () => {
    const accepted = await simulate([[row(101)]], { pendingPolls: 3 });
    expect(accepted.errors).toBe(0);
    expect(accepted.rerequests).toBe(1);
    expect(JSON.parse(accepted.output).reviewId).toBe(101);
    expect(accepted.remoteSleeps).toBe(0);
    expect(accepted.remoteDurations.every(milliseconds => milliseconds < 60_000)).toBe(true);
    expect(accepted.elapsed).toBeGreaterThan(180_000);
  });

  test("a review longer than Fly exec's 60-second limit uses bounded observations", async () => {
    const accepted = await simulate([[row(101)]], { pendingPolls: 3, enforceExecLimit: true });
    expect(accepted.errors).toBe(0);
    expect(accepted.rerequests).toBe(1);
    expect(JSON.parse(accepted.output).reviewId).toBe(101);
    expect(accepted.remoteSleeps).toBe(0);
    expect(accepted.remoteDurations.every(milliseconds => milliseconds < 60_000)).toBe(true);
    expect(accepted.elapsed).toBeGreaterThan(180_000);
  });

  test("the runner rejects a response that arrives after its overall deadline", async () => {
    let now = 1800000000000;
    const invoke = () => {
      now += 10 * 60_000;
      return { ...input, state: 'accepted', reviewId: 101, advisoryCheckRunId: 201, gateCheckRunId: 202 };
    };
    await expect(awaitOwnedHostedReview(input, invoke, { now: () => now, sleep: async () => {} }))
      .rejects.toThrow('deadline exceeded');
  });

  test.each([
    { state: 'retry', watermark: 101 },
    { state: 'waiting', watermark: -1 },
    { state: 'accepted', reviewId: 101, advisoryCheckRunId: 201, gateCheckRunId: 202 },
  ])("the initial request cannot return an unbound retry or accepted attempt", async observation => {
    await expect(awaitOwnedHostedReview(input, () => ({ ...input, ...observation }), {
      now: () => 1800000000000, sleep: async () => {},
    })).rejects.toThrow();
  });

  test("an identical CLI version on the source worker cannot authorize target acceptance", async () => {
    const sourceOnly = await simulate([[row(101, { release_match: false })]]);
    expect(sourceOnly.output).toBe("");
    expect(sourceOnly.errors).toBeGreaterThan(0);
    const accepted = await simulate([[row(101, { release_match: false })], [row(102)]]);
    expect(JSON.parse(accepted.output).reviewId).toBe(102);
    expect(accepted.rerequests).toBe(2);
    const wrongRuntime = await simulate([[row(101)]], { executingRelease: randomBytes(20).toString("hex") });
    expect(wrongRuntime.output).toBe("");
    expect(wrongRuntime.tokenMints).toBe(0);
    expect(wrongRuntime.rerequests).toBe(0);
  });

  test.each([5, 6, 7])("target claim number %i respects the six-request bound", async count => {
    const attempts = Array.from({ length: count }, (_, i) => [row(101 + i, { release_match: i + 1 === count })]);
    const result = await simulate(attempts);
    expect(result.rerequests).toBe(Math.min(count, 6));
    if (count <= 6) expect(JSON.parse(result.output).reviewId).toBe(100 + count);
    else expect(result.output).toBe("");
  });

  test("three source-worker claims leave room for a completed target review", async () => {
    const accepted = await simulate([
      [row(101, { release_match: false })],
      [row(102, { release_match: false, status: "failed", no_error: false })],
      [row(103, { release_match: false })],
      [row(104)],
    ]);
    expect(accepted.errors).toBe(0);
    expect(accepted.rerequests).toBe(4);
    expect(JSON.parse(accepted.output).reviewId).toBe(104);
    expect(accepted.elapsed).toBeLessThan(9 * 60_000);
  });

  test.each([0, 4, 5])("observes a queued retry after %i source claims without another request", async count => {
    const attempts = Array.from({ length: count }, (_, i) => [row(101 + i, { release_match: false })]);
    attempts.push([row(106, { status: "failed", no_error: false, release_match: false })]);
    const accepted = await simulate(attempts, { retry: { failedId: 106, next: row(107) } });
    expect(accepted.rerequests).toBe(count + 1);
    expect(accepted.errors).toBe(0);
    expect(JSON.parse(accepted.output).reviewId).toBe(107);
  });

  test("a stuck job remains bounded and a source retry cannot prove acceptance", async () => {
    const failed = row(101, { status: "failed", no_error: false });
    const stuck = await simulate([[failed]], { retry: { failedId: 101 } });
    expect(stuck.output).toBe("");
    expect(stuck.rerequests).toBe(1);
    expect(stuck.elapsed).toBeLessThanOrEqual(9 * 60_000);
    const source = await simulate([[failed], [row(103)]], {
      retry: { failedId: 101, next: row(102, { release_match: false }) },
    });
    expect(source.rerequests).toBe(2);
    expect(JSON.parse(source.output).reviewId).toBe(103);
  });

  test("source-only claims remain bounded and never authorize replacement", async () => {
    const sourceOnly = await simulate(Array.from({ length: 7 }, (_, i) => [
      row(101 + i, { release_match: false }),
    ]));
    expect(sourceOnly.output).toBe("");
    expect(sourceOnly.errors).toBeGreaterThan(0);
    expect(sourceOnly.rerequests).toBe(6);
  });

  test("generated duplicate and reordered observations cannot borrow another attempt or head", async () => {
    for (let seed = 0; seed < 12; seed++) {
      const source = row(101, { cli_match: false });
      const targetRow = row(102);
      const duplicate = row(103, { cli_match: false });
      const second = seed % 2 ? [duplicate, targetRow] : [targetRow, duplicate];
      const observed = await simulate([[source], second]);
      expect(JSON.parse(observed.output).reviewId).toBe(102);
      expect(observed.rerequests).toBe(2);
      const wrong = await simulate([[source], [row(102, { repository: "other/repository" }),
        row(103, { head: randomBytes(20).toString("hex") })]]);
      expect(wrong.output).toBe("");
      expect(wrong.rerequests).toBe(2);
    }
  });

  test.each([
    { attempts: [[row(101, { cli_match: false })]] },
    { attempts: [[row(101, { status: "running", finished: false })]] },
    { attempts: [[]] },
    { attempts: [[row(101), row(102, { status: "running", finished: false })]] },
  ])("missing, source-only or incomplete proof remains inconclusive", async ({ attempts }) => {
    const result = await simulate(attempts);
    expect(result.output).toBe("");
    expect(result.errors).toBeGreaterThan(0);
  });

  test("refuses multi-PR association and local ownership mismatch before rerequest", async () => {
    const multi = await simulate([[row(101)]], { associations: 2 });
    expect(multi.rerequests).toBe(0);
    expect(multi.output).toBe("");
    const unowned = await simulate([[row(101)]], { previousCount: 0 });
    expect(unowned.tokenMints).toBe(0);
    expect(unowned.calls).toHaveLength(0);
  });

  test.each([{ selectedHead: randomBytes(20).toString("hex") },
    { checkHead: randomBytes(20).toString("hex") }, { checkExternalId: "other-attempt" },
    { rerunStatus: 202 }, { advisoryConclusion: "failure" }])("refuses head, check attempt or rerequest mismatch", async options => {
      const result = await simulate([[row(101)]], options);
      expect(result.output).toBe("");
      expect(result.errors).toBeGreaterThan(0);
    });
});
