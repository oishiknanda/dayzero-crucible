// Runs candidate code in a hosted sandbox (Judge0 or OnlineCompiler.io) against test cases. Returns available:false when no sandbox is configured
// or the language/signature is unsupported, so the page can fall back to its previous behaviour.
import { NextRequest, NextResponse } from "next/server";
import { guard } from "../../../lib/rateGuard";
import { buildCppProgram, buildJavaScriptProgram, buildPythonProgram, normalizeExpected, normalizeInput, parseCppSignature, type RunnerLanguage } from "../../../lib/runner/harness";
import { loadRunnableProblem } from "../../../lib/runner/problemLookup";
import { JUDGE0_LANGUAGE_IDS, judge0Configured, runOne, type CaseResult } from "../../../lib/runner/judge0";
import { onlineCompilerConfigured, onlineCompilerSupports, runOneOnlineCompiler } from "../../../lib/runner/onlinecompiler";

export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_CODE_CHARS = 30_000;
const MAX_CASES = 30;

const unavailable = (reason: string) => NextResponse.json({ available: false, reason });

export async function POST(request: NextRequest) {
  const blocked = await guard(request, { scope: "run", user: 90, anon: 20, maxBytes: 400_000 });
  if (blocked) return blocked;
  // Judge0 is used when configured; otherwise OnlineCompiler.io when it has a key.
  const provider = judge0Configured() ? "judge0" : onlineCompilerConfigured() ? "onlinecompiler" : null;
  if (!provider) return unavailable("sandbox_not_configured");

  let body: { problemId?: string; company?: string; language?: string; code?: string; scope?: string };
  try { body = await request.json(); } catch { return NextResponse.json({ error: "Invalid request." }, { status: 400 }); }

  const language = String(body.language || "") as RunnerLanguage;
  const code = String(body.code || "");
  const problemId = String(body.problemId || "").slice(0, 120);
  if (!(language in JUDGE0_LANGUAGE_IDS) || (provider === "onlinecompiler" && !onlineCompilerSupports(language))) return unavailable("unsupported_language");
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

  const runCase = (i: number): Promise<CaseResult> =>
    provider === "judge0"
      ? runOne(JUDGE0_LANGUAGE_IDS[language], program!, stdins[i]!, expecteds[i]!)
      : runOneOnlineCompiler(language, program!, stdins[i]!, expecteds[i]!);
  // The first case runs alone so a compile error shows once; the free OnlineCompiler.io plan allows 2-4 runs at once, so use 2.
  const first = await runCase(0);
  let results: CaseResult[] = [first];
  if (first.error?.startsWith("Compilation error")) {
    results = pairs.map(() => first);
  } else {
    const width = provider === "judge0" ? pairs.length : 2;
    for (let i = 1; i < pairs.length; i += width) {
      const batch = await Promise.all(pairs.slice(i, i + width).map((_p, k) => runCase(i + k)));
      results.push(...batch);
    }
  }
  if (results.every((r) => r.error === "Runner unavailable. Please try again.")) return unavailable("runner_unreachable");
  return NextResponse.json({ available: true, results: results.map((r, i) => (i < problem.visible.length ? r : { ...r, output: "" })) });
}
