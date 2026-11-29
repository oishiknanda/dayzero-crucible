import { describe, expect, it } from "vitest";
import { normalizeInput, buildCppProgram, buildPythonProgram, extractResult, outputsMatch, parseCppSignature, RESULT_MARKER } from "./harness";

const CPP = `class Solution {
public:
    vector<int> twoSum(vector<int>& nums, int target) {
        // Write your solution here
    }
};`;
const PY = `class Solution:
    def twoSum(self, nums: List[int], target: int) -> List[int]:
        pass`;

describe("runner harness", () => {
  it("reads a C++ signature and rejects unsupported types", () => {
    expect(parseCppSignature(CPP)).toEqual({
      returns: "vector<int>",
      method: "twoSum",
      params: [{ type: "vector<int>", name: "nums" }, { type: "int", name: "target" }],
    });
    expect(parseCppSignature("class Solution {\npublic:\n    ListNode* f(ListNode* h) {\n    }\n};")).toBeNull();
  });

  it("wraps C++ and Python so the result is printed after the marker", () => {
    expect(buildCppProgram(CPP, parseCppSignature(CPP)!)).toContain(RESULT_MARKER);
    expect(buildPythonProgram(PY, PY)).toContain("Solution().twoSum(*_args)");
  });

  it("ignores anything the candidate printed before the result", () => {
    expect(extractResult("debug line\n" + RESULT_MARKER + "[0,1]\n")).toBe("[0,1]");
    expect(extractResult("nothing here")).toBeNull();
  });

  it("compares outputs ignoring spacing and float noise", () => {
    expect(outputsMatch("[1, 2]", "[1,2]")).toBe(true);
    expect(outputsMatch("true", "true")).toBe(true);
    expect(outputsMatch("0.30000000000000004", "0.3")).toBe(true);
    expect(outputsMatch("[1,2]", "[2,1]")).toBe(false);
    expect(outputsMatch('"a"', '"b"')).toBe(false);
  });

  it("normalizes both test-input styles to one JSON value per line", () => {
    expect(normalizeInput("[2,7,11,15]\n9")).toBe("[2,7,11,15]\n9");
    expect(normalizeInput("[1, 10, 25], 90")).toBe("[1,10,25]\n90");
    expect(normalizeInput('"a b"')).toBe('"a b"');
    expect(normalizeInput("nums = [1,2]")).toBeNull();
  });
});
