// Server-only: finds a problem's real test cases by id, so the browser never has to send them (and so cannot tamper with them).
import { getProblemById } from "../../data/problemsRegistry";
import { listProblemOverrides } from "../problemsDb";

export interface RunnableCase { input: string; expectedOutput: string }
export interface RunnableProblem { visible: RunnableCase[]; hidden: RunnableCase[]; starterTemplates: Record<string, string> }

const asCases = (v: unknown): RunnableCase[] =>
  Array.isArray(v)
    ? v.filter((c): c is RunnableCase => !!c && typeof (c as RunnableCase).input === "string" && typeof (c as RunnableCase).expectedOutput === "string")
        .map((c) => ({ input: c.input, expectedOutput: c.expectedOutput }))
    : [];

/** Database edits win over the built-in question, matching what the page shows the candidate. */
export async function loadRunnableProblem(problemId: string, companyHint: string): Promise<RunnableProblem | null> {
  const builtin = getProblemById(problemId) as unknown as Record<string, unknown> | undefined;
  let source: Record<string, unknown> | undefined = builtin;
  const company = String((builtin && builtin.company) || companyHint || "").trim();
  if (company) {
    try {
      const edited = (await listProblemOverrides(company)).problems[problemId];
      if (edited && typeof edited === "object") source = edited as Record<string, unknown>;
    } catch { /* database unavailable: use the built-in question */ }
  }
  if (!source) return null;
  const visible = asCases(source.visibleTestCases).length ? asCases(source.visibleTestCases) : asCases(source.testCases);
  const hidden = asCases(source.hiddenTestCases);
  const starters = (source.starterTemplates && typeof source.starterTemplates === "object" ? source.starterTemplates : {}) as Record<string, string>;
  return visible.length + hidden.length ? { visible, hidden, starterTemplates: starters } : null;
}
