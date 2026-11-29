// Thin client for a Judge0 server (self-hosted or RapidAPI). Candidate code only ever runs there, never on this app server.
import { extractResult, outputsMatch } from "./harness";

export const JUDGE0_LANGUAGE_IDS = { python: 71, cpp: 54, javascript: 63 } as const;

export interface CaseResult { passed: boolean; output: string; runtimeMs: number; error?: string }

export const judge0Configured = () => Boolean(process.env.JUDGE0_URL);

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const fromB64 = (s?: string | null) => (s ? Buffer.from(s, "base64").toString("utf8") : "");

function headers(): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  if (process.env.JUDGE0_AUTH_TOKEN) h["X-Auth-Token"] = process.env.JUDGE0_AUTH_TOKEN;
  if (process.env.JUDGE0_RAPIDAPI_KEY) {
    h["X-RapidAPI-Key"] = process.env.JUDGE0_RAPIDAPI_KEY;
    h["X-RapidAPI-Host"] = process.env.JUDGE0_RAPIDAPI_HOST || "judge0-ce.p.rapidapi.com";
  }
  return h;
}

/** Runs one program against one stdin and compares the printed result with the expected output. */
export async function runOne(languageId: number, program: string, stdin: string, expected: string): Promise<CaseResult> {
  try {
    const res = await fetch(`${process.env.JUDGE0_URL!.replace(/\/$/, "")}/submissions?base64_encoded=true&wait=true`, {
      method: "POST",
      headers: headers(),
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        source_code: b64(program),
        language_id: languageId,
        stdin: b64(stdin),
        cpu_time_limit: 2,
        wall_time_limit: 6,
        memory_limit: 256_000,
      }),
    });
    if (!res.ok) return { passed: false, output: "", runtimeMs: 0, error: "Runner unavailable. Please try again." };
    const j = await res.json();
    const statusId: number = j?.status?.id ?? 0;
    const runtimeMs = Math.round(Number(j?.time || 0) * 1000);
    if (statusId === 6) return { passed: false, output: "", runtimeMs, error: "Compilation error:\n" + fromB64(j.compile_output).slice(0, 1500) };
    if (statusId === 5) return { passed: false, output: "", runtimeMs, error: "Time limit exceeded." };
    if (statusId >= 7 && statusId <= 12) {
      const why = statusId === 11 || statusId === 12 ? "Runtime error" : "Runtime error";
      return { passed: false, output: "", runtimeMs, error: why + ":\n" + (fromB64(j.stderr) || fromB64(j.message) || j?.status?.description || "").slice(0, 800) };
    }
    if (statusId !== 3) return { passed: false, output: "", runtimeMs, error: "Runner error: " + (j?.status?.description || "unknown") };
    const printed = extractResult(fromB64(j.stdout));
    if (printed === null) return { passed: false, output: "", runtimeMs, error: "No result returned. Make sure your solution returns a value." };
    return { passed: outputsMatch(printed, expected), output: printed.slice(0, 500), runtimeMs };
  } catch {
    return { passed: false, output: "", runtimeMs: 0, error: "Runner unavailable. Please try again." };
  }
}
