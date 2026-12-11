import { NextResponse } from "next/server";

import { REGIONAL_ORIGINS, readyServiceRegion } from "@/lib/regional-ingress";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Deployment readiness, not a promise about third-party model processing. */
export async function GET(): Promise<NextResponse> {
  const region = readyServiceRegion();
  return NextResponse.json(
    {
      defaultRegion: "eu",
      servingRegion: region,
      regionalDeploymentReady: region !== null,
      endpoints: Object.entries(REGIONAL_ORIGINS).map(([id, origin]) => ({
        region: id,
        api: `${origin}/api`,
        console: origin,
      })),
    },
    { headers: { "cache-control": "no-store" } },
  );
}
