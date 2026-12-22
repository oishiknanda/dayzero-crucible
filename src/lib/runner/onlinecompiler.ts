// Runner for the OnlineCompiler.io hosted API: needs only an API key, no server of your own.
import { extractResult, outputsMatch, type RunnerLanguage } from "./harness";
import type { CaseResult } from "./judge0";

const COMPILERS: Partial<Record<RunnerLanguage, string>> = {
  python: process.env.ONLINECOMPILER_PYTHON || "python-3.14",
  cpp: process.env.ONLINECOMPILER_CPP || "g++-15",
};

export const onlineCompilerConfigured = () => Boolean(process.env.ONLINECOMPILER_API_KEY);
export const onlineCompilerSupports = (language: string) => language in COMPILERS;

// A correct solution finishes in well under this; waiting longer only helps infinite loops hold up the whole submission.
const RUN_TIMEOUT_MS = 10_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const UNAVAILABLE = "Runner unavailable. Please try again.";

export async function runOneOnlineCompiler(language: RunnerLanguage, program: string, stdin: string, expected: string): Promise<CaseResult> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch("https://api.onlinecompiler.io/api/run-code-sync/", {
        method: "POST",
        headers: { Authorization: process.env.ONLINECOMPILER_API_KEY!, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
        body: JSON.stringify({ compiler: COMPILERS[language], code: program, input: stdin }),
      });
      if (res.status === 429) {
        const wait = Number(res.headers.get("Retry-After") || 0);
        if (!wait) return { passed: false, output: "", runtimeMs: 0, error: UNAVAILABLE }; // monthly allowance spent
        await sleep(Math.min(wait, 5) * 1000);
        continue;
      }
      if (!res.ok) return { passed: false, output: "", runtimeMs: 0, error: UNAVAILABLE };
      const j = await res.json();
      const runtimeMs = Math.round(Number(j?.time || 0) * 1000);
      const printed = extractResult(String(j?.output || ""));
      if (printed !== null) return { passed: outputsMatch(printed, expected), output: printed.slice(0, 500), runtimeMs };
      const status = String(j?.status || "").toLowerCase();
      const err = String(j?.error || "").slice(0, 1500);
      if (/time/.test(status)) return { passed: false, output: "", runtimeMs, error: "Time limit exceeded." };
      if (j?.exit_code && j.exit_code !== 0 || status !== "success") {
        const compile = /error:|undefined reference|ld returned|SyntaxError|IndentationError/.test(err) && !/Traceback/.test(err);
        return { passed: false, output: "", runtimeMs, error: (compile && language === "cpp" ? "Compilation error:\n" : "Runtime error:\n") + err };
      }
      return { passed: false, output: "", runtimeMs, error: "No result returned. Make sure your solution returns a value." };
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      return { passed: false, output: "", runtimeMs: 0, error: timedOut ? "Time limit exceeded." : UNAVAILABLE };
    }
  }
  return { passed: false, output: "", runtimeMs: 0, error: UNAVAILABLE };
}
