// Client side of /api/run: runs the candidate's code in the sandbox and shapes the answer like the older in-browser runner.
import type { EvaluationReport } from "./codeRunner";

interface RunArgs {
  language: string;
  code: string;
  starterTemplate: string;
  visible: Array<{ input: string; expectedOutput: string }>;
  hidden: Array<{ input: string; expectedOutput: string }>;
}

/** Returns null when the sandbox is not available, so the caller can fall back to the older checks. */
export async function runInSandbox({ language, code, starterTemplate, visible, hidden }: RunArgs): Promise<EvaluationReport | null> {
  const all = [...visible, ...hidden];
  if (all.length === 0) return null;
  try {
    const res = await fetch("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        language,
        code,
        starterTemplate,
        cases: all.map((c) => ({ input: c.input, expectedOutput: c.expectedOutput })),
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.available || !Array.isArray(data.results) || data.results.length !== all.length) return null;

    const results = data.results as Array<{ passed: boolean; output: string; runtimeMs: number; error?: string }>;
    const cases = results.map((r, i) => {
      const isHidden = i >= visible.length;
      const output = r.passed
        ? `Passed (${r.runtimeMs}ms)`
        : r.error
          ? r.error
          : isHidden
            ? "Wrong answer"
            : `Expected ${all[i].expectedOutput}, got ${r.output}`;
      return { id: i + 1, isHidden, passed: r.passed, output };
    });
    const visiblePassed = cases.filter((c) => !c.isHidden && c.passed).length;
    const hiddenPassed = cases.filter((c) => c.isHidden && c.passed).length;
    const allPassed = visiblePassed + hiddenPassed === cases.length;
    const hadError = results.some((r) => r.error && !r.passed);
    return {
      status: allPassed ? "Accepted" : hadError ? "Runtime Error" : "Wrong Answer",
      visiblePassed,
      visibleTotal: visible.length,
      hiddenPassed,
      hiddenTotal: hidden.length,
      runtimeMs: Math.max(0, ...results.map((r) => r.runtimeMs)),
      cases,
    };
  } catch {
    return null;
  }
}
