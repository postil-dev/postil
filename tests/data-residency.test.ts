import { describe, expect, test } from "bun:test";

import { parseDataResidency, DATA_RESIDENCY_PLACEMENT } from "@/lib/data-residency";

describe("organization residency preference", () => {
  test("accepts only explicit supported values", () => {
    expect(parseDataResidency("eu")).toBe("eu");
    expect(parseDataResidency("us")).toBe("us");
    for (const value of [null, "", "EU", "uk", "us ", new File([], "eu")]) {
      expect(parseDataResidency(value)).toBeNull();
    }
  });
  test("keeps the selected region distinct from the observed database placement", () => {
    expect(DATA_RESIDENCY_PLACEMENT).toBe("UK (London)");
  });
});
