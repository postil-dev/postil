import { describe, expect, test } from "bun:test";

import { parseDataResidency } from "@/lib/data-residency";

describe("organization residency preference", () => {
  test("accepts only explicit supported values", () => {
    expect(parseDataResidency("eu")).toBe("eu");
    expect(parseDataResidency("us")).toBe("us");
    for (const value of [null, "", "EU", "uk", "us ", new File([], "eu")]) {
      expect(parseDataResidency(value)).toBeNull();
    }
  });
});
