import { describe, expect, it } from "vitest";
import { loadRunnableProblem } from "./problemLookup";

describe("loadRunnableProblem", () => {
  it("returns the visible and hidden test cases of a built-in problem", async () => {
    const p = await loadRunnableProblem("goog-intern-s1-r1-q1", "");
    expect(p?.visible.length).toBeGreaterThan(0);
    expect(p?.hidden.length).toBeGreaterThan(0);
    expect(p?.starterTemplates.python).toContain("class Solution");
  });
  it("returns null for an unknown problem", async () => {
    expect(await loadRunnableProblem("does-not-exist", "")).toBeNull();
  });
});
