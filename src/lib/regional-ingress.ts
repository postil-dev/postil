export type ServiceRegion = "eu" | "us";

/** A regional origin serves both the API and its same-origin console. */
export const REGIONAL_ORIGINS: Readonly<Record<ServiceRegion, string>> = {
  eu: "https://eu.postil.dev",
  us: "https://us.postil.dev",
};

const COMPUTE_REGIONS: Record<ServiceRegion, readonly string[]> = {
  eu: ["ams", "arn", "cdg", "fra", "mad", "waw"],
  us: ["iad", "ewr", "ord", "dfw", "lax", "sjc", "sea", "bos", "den", "mia", "phx"],
};
const DATABASE_REGIONS: Record<ServiceRegion, readonly string[]> = {
  eu: ["eu-central-1", "eu-west-1", "eu-west-3", "eu-north-1", "eu-south-1", "eu-south-2"],
  us: ["us-east-1", "us-east-2", "us-west-1", "us-west-2"],
};

type RegionalEnvironment = {
  [name: string]: string | undefined;
  POSTIL_REGION?: string;
  POSTIL_DATABASE_REGION?: string;
  POSTIL_PUBLIC_URL?: string;
  DATABASE_URL?: string;
  FLY_REGION?: string;
};

/** Return display metadata only; never serialize the connection address. */
export function primaryDatabasePlacement(environment: RegionalEnvironment = process.env): string {
  let addressRegion: string | undefined;
  try {
    addressRegion = new URL(environment.DATABASE_URL ?? "").hostname.match(
      /(?:^|[.-])((?:eu|us)-(?:central|west|east|north|south)-[1-9])(?:[.-]|$)/,
    )?.[1];
  } catch {
    return "Not verified";
  }
  if (addressRegion && environment.POSTIL_DATABASE_REGION && addressRegion !== environment.POSTIL_DATABASE_REGION) {
    return "Not verified";
  }
  const region = environment.POSTIL_DATABASE_REGION || addressRegion;
  if (region === "eu-west-2") return "UK (London)";
  if (region === "eu-central-2") return "Switzerland (Zurich)";
  if (region && DATABASE_REGIONS.eu.includes(region)) return "European Union (EU)";
  if (region && DATABASE_REGIONS.us.includes(region)) return "United States (US)";
  return "Not verified";
}

/**
 * Declare a database region only after checking provider metadata during
 * deployment admission. A regional hostname alone never enables a region.
 * London and Zurich deliberately do not qualify as EU locations.
 */
export function readyServiceRegion(
  environment: RegionalEnvironment = process.env,
): ServiceRegion | null {
  const region = environment.POSTIL_REGION;
  if (region !== "eu" && region !== "us") return null;
  if (!COMPUTE_REGIONS[region].includes(environment.FLY_REGION ?? "")) return null;
  const databaseRegion = environment.POSTIL_DATABASE_REGION ?? "";
  if (!DATABASE_REGIONS[region].includes(databaseRegion)) return null;
  try {
    const origin = new URL(environment.POSTIL_PUBLIC_URL ?? "");
    if (origin.href !== `${REGIONAL_ORIGINS[region]}/`) return null;
    const database = new URL(environment.DATABASE_URL ?? "");
    if (database.protocol !== "postgres:" && database.protocol !== "postgresql:") return null;
    // Supabase pooler addresses include their AWS region. Direct project
    // addresses are opaque and use the provider-verified declaration above.
    const addressRegion = database.hostname.match(
      /(?:^|[.-])((?:eu|us)-(?:central|west|east|north|south)-[1-9])(?:[.-]|$)/,
    )?.[1];
    if (addressRegion && addressRegion !== databaseRegion) return null;
    return region;
  } catch {
    return null;
  }
}

/** Reject an unavailable regional host before auth, telemetry or route work. */
export function guardRegionalIngress(
  request: Request,
  environment: RegionalEnvironment = process.env,
): Response | undefined {
  // Forwarded host headers are untrusted. Host is the incoming origin; the
  // request URL is the fallback for direct requests without a Host header.
  const host = (request.headers.get("host") ?? new URL(request.url).host)
    .toLowerCase()
    .replace(/:\d+$/, "");
  const requested = (Object.keys(REGIONAL_ORIGINS) as ServiceRegion[]).find(
    (region) => host === new URL(REGIONAL_ORIGINS[region]).hostname,
  );
  if (!requested || readyServiceRegion(environment) === requested) return undefined;
  const requestId = crypto.randomUUID();
  return Response.json(
    {
      type: "about:blank",
      title: "Regional service unavailable",
      status: 503,
      code: "region_unavailable",
      detail: "This regional endpoint is not ready to process requests. No request was forwarded to another region.",
      region: requested,
      requestId,
    },
    { status: 503, headers: { "content-type": "application/problem+json", "cache-control": "no-store", "x-request-id": requestId } },
  );
}
