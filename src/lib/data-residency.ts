export type DataResidency = "eu" | "us";

export function parseDataResidency(value: FormDataEntryValue | null): DataResidency | null {
  return value === "eu" || value === "us" ? value : null;
}
