export type DataResidency = "eu" | "us";

export function parseDataResidency(value: FormDataEntryValue | null): DataResidency | null {
  return value === "eu" || value === "us" ? value : null;
}

/** A selected region is a request until regional storage is available. */
export const DATA_RESIDENCY_PLACEMENT = "UK (London)";
