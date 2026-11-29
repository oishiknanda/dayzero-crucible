// Runs candidate code in the sandbox (Judge0) against test cases. Returns available:false when no sandbox is configured
// or the language/signature is unsupported, so the page can fall back to its previous behaviour.
import { NextRequest, NextResponse } from "next/server";
import { guard } from "../../../lib/rateGuard";
import { buildCppProgram, buildJavaScriptProgram, buildPythonProgram, normalizeExpected, normalizeInput, parseCppSignature, type RunnerLanguage } from "../../../lib/runner/harness";
import { loadRunnableProblem } from "../../../lib/runner/problemLookup";
import { JUDGE0_LANGUAGE_IDS, judge0Configured, runOne, type CaseResult } from "../../../lib/runner/judge0";

export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_CODE_CHARS = 30_000;
const MAX_CASES = 30;

const unavailable = (reason: string) => NextResponse.json({ available: false, reason });

export async function POST(request: NextRequest) {
  const blocked = await guard(request, { scope: "run", user: 90, anon: 20, maxBytes: 400_000 });
  if (blocked) return blocked;
  if (!judge0Configured()) return unavailable("sandbox_not_configured");

  let body: { problemId?: string; company?: string; language?: string; code?: string; scope?: string };
  try { body = await request.json(); } catch { return NextResponse.json({ error: "Invalid request." }, { status: 400 }); }

  const language = String(body.language || "") as RunnerLanguage;
  const code = String(body.code || "");
  const problemId = String(body.problemId || "").slice(0, 120);
  if (!(language in JUDGE0_LANGUAGE_IDS)) return unavailable("unsupported_language");
  if (!code.trim() || code.length > MAX_CODE_CHARS || !problemId) return NextResponse.json({ error: "Invalid request." }, { status: 400 });

  // Test cases come from the server, never from the request.
  const problem = await loadRunnableProblem(problemId, String(body.company || "").slice(0, 60));
  if (!problem) return unavailable("unknown_problem");
  const starter = problem.starterTemplates[language] || "";
  const cases = (body.scope === "visible" ? problem.visible : [...problem.visible, ...problem.hidden]).slice(0, MAX_CASES);
  const pairs = cases.map((c) => ({ input: c.input, expected: c.expectedOutput }));

  // Only problems whose test cases are JSON values can be run; others keep the older checks.
  const stdins = pairs.map((p) => normalizeInput(p.input));
  const expecteds = pairs.map((p) => normalizeExpected(p.expected));
  if (stdins.some((x) => x === null) || expecteds.some((x) => x === null)) return unavailable("unsupported_test_format");

  let program: string | null = null;
  if (language === "python") program = buildPythonProgram(code, starter);
  else if (language === "javascript") program = buildJavaScriptProgram(code, starter);
  else {
    const sig = parseCppSignature(starter) || parseCppSignature(code);
    program = sig ? buildCppProgram(code, sig) : null;
  }
  if (!program) return unavailable("unsupported_signature");

  const id = JUDGE0_LANGUAGE_IDS[language];
  // First case alone: a compile error should surface once, not once per case.
  const first = await runOne(id, program, stdins[0]!, expecteds[0]!);
  let results: CaseResult[] = [first];
  if (first.error?.startsWith("Compilation error")) {
    results = pairs.map(() => first);
  } else {
    const rest = await Promise.all(pairs.slice(1).map((_p, i) => runOne(id, program!, stdins[i + 1]!, expecteds[i + 1]!)));
    results = [first, ...rest];
  }
  if (results.every((r) => r.error === "Runner unavailable. Please try again.")) return unavailable("runner_unreachable");
  return NextResponse.json({ available: true, results: results.map((r, i) => (i < problem.visible.length ? r : { ...r, output: "" })) });
}
