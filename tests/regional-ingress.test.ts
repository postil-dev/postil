import { describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";

import { guardRegionalIngress, primaryDatabasePlacement, readyServiceRegion } from "../src/lib/regional-ingress";
import { middleware } from "../src/middleware";
import { GET as regionsMetadata } from "../src/app/api/regions/route";
import { validateEnv } from "../src/lib/env";

const european = {
  POSTIL_REGION: "eu", POSTIL_DATABASE_REGION: "eu-central-1", FLY_REGION: "fra",
  POSTIL_PUBLIC_URL: "https://eu.postil.dev",
  DATABASE_URL: "postgresql://fixture@aws-0-eu-central-1.pooler.supabase.com/postgres",
};
const american = {
  POSTIL_REGION: "us", POSTIL_DATABASE_REGION: "us-east-1", FLY_REGION: "iad",
  POSTIL_PUBLIC_URL: "https://us.postil.dev",
  DATABASE_URL: "postgresql://fixture@aws-0-us-east-1.pooler.supabase.com/postgres",
};

describe("regional ingress", () => {
  test("database placement follows server configuration without exposing the address", () => {
    expect(primaryDatabasePlacement({})).toBe("Not verified");
    expect(primaryDatabasePlacement(european)).toBe("European Union (EU)");
    expect(primaryDatabasePlacement(american)).toBe("United States (US)");
    expect(primaryDatabasePlacement({ DATABASE_URL: "postgresql://fixture@pooler.eu-west-2.example.test/postgres" })).toBe("UK (London)");
    expect(primaryDatabasePlacement({ ...european, POSTIL_DATABASE_REGION: "us-east-1" })).toBe("Not verified");
  });
  test("keeps the existing unregionalized service usable", () => {
    expect(readyServiceRegion({})).toBeNull();
    expect(guardRegionalIngress(new Request("https://postil.dev/api/health"), {})).toBeUndefined();
  });

  test("does not accept a regional name without real location configuration", async () => {
    for (const region of ["eu", "us"]) {
      const response = guardRegionalIngress(new Request(`https://${region}.postil.dev/api/reviews`, { method: "POST" }), {});
      expect(response?.status).toBe(503);
      expect(response?.headers.get("content-type")).toContain("application/problem+json");
      expect(response?.headers.get("location")).toBeNull();
      expect((await response?.json()).code).toBe("region_unavailable");
    }
  });

  test("permits matching API and console origins in both ready regions", () => {
    for (const [region, environment] of [["eu", european], ["us", american]] as const) {
      expect(readyServiceRegion(environment)).toBe(region);
      for (const path of ["/api/health", "/orgs/example/settings", "/api/auth/callback"]) {
        expect(guardRegionalIngress(new Request(`https://${region}.postil.dev${path}`), environment)).toBeUndefined();
      }
    }
  });

  test("never forwards regional traffic to the other configured region", () => {
    expect(guardRegionalIngress(new Request("https://eu.postil.dev/api/reviews"), american)?.status).toBe(503);
    expect(guardRegionalIngress(new Request("https://us.postil.dev/api/reviews"), european)?.status).toBe(503);
  });

  test("London and Swiss infrastructure do not qualify as EU residency", () => {
    expect(readyServiceRegion({ ...european, FLY_REGION: "lhr" })).toBeNull();
    expect(readyServiceRegion({ ...european, POSTIL_DATABASE_REGION: "eu-west-2" })).toBeNull();
    expect(readyServiceRegion({ ...european, POSTIL_DATABASE_REGION: "eu-central-2" })).toBeNull();
  });

  test("rejects inconsistent database location and canonical auth origin", () => {
    expect(readyServiceRegion({ ...european, DATABASE_URL: american.DATABASE_URL })).toBeNull();
    expect(readyServiceRegion({ ...european, POSTIL_PUBLIC_URL: "https://postil.dev" })).toBeNull();
    expect(readyServiceRegion({ ...european, POSTIL_PUBLIC_URL: "https://eu.postil.dev/unrelated" })).toBeNull();
    expect(readyServiceRegion({ ...european, DATABASE_URL: "invalid" })).toBeNull();
  });

  test("uses the actual Host behind the proxy and ignores forged forwarded hosts", () => {
    const request = new Request("http://localhost:3000/api/health", { headers: { host: "EU.POSTIL.DEV:443", "x-forwarded-host": "us.postil.dev" } });
    expect(guardRegionalIngress(request, american)?.status).toBe(503);
    expect(guardRegionalIngress(request, european)).toBeUndefined();
    expect(guardRegionalIngress(new Request("https://postil.dev", { headers: { "x-forwarded-host": "eu.postil.dev" } }), {})).toBeUndefined();
  });

  test("rejects an unready regional request before telemetry or account redirects", async () => {
    const previous = process.env.POSTIL_REGION;
    delete process.env.POSTIL_REGION;
    try {
      let backgroundTasks = 0;
      const response = await middleware(
        new NextRequest("https://eu.postil.dev/orgs/example/settings"),
        { waitUntil() { backgroundTasks += 1; } } as never,
      );
      expect(response.status).toBe(503);
      expect(response.headers.has("location")).toBe(false);
      expect(backgroundTasks).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.POSTIL_REGION;
      else process.env.POSTIL_REGION = previous;
    }
  });

  test("discovery distinguishes default EU from a deployment that is not regionalized", async () => {
    const previous = process.env.POSTIL_REGION;
    delete process.env.POSTIL_REGION;
    try {
      const response = await regionsMetadata();
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        defaultRegion: "eu", servingRegion: null, regionalDeploymentReady: false,
        endpoints: [
          { region: "eu", api: "https://eu.postil.dev/api", console: "https://eu.postil.dev" },
          { region: "us", api: "https://us.postil.dev/api", console: "https://us.postil.dev" },
        ],
      });
    } finally {
      if (previous === undefined) delete process.env.POSTIL_REGION;
      else process.env.POSTIL_REGION = previous;
    }
  });

  test("invalid regional placement prevents every managed process from starting", () => {
    const previous = process.env.POSTIL_REGION;
    process.env.POSTIL_REGION = "unknown";
    try {
      for (const processKind of ["web", "worker", "monitor"] as const) {
        expect(() => validateEnv(processKind)).toThrow("regional compute, provider-verified database location and canonical origin must match POSTIL_REGION");
      }
    } finally {
      if (previous === undefined) delete process.env.POSTIL_REGION;
      else process.env.POSTIL_REGION = previous;
    }
  });
});
