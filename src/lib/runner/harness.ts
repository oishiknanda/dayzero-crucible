// Builds the complete program that is sent to the sandbox for one submission, and compares its output.
// Test-case format used by every problem: `input` = one JSON value per line (one line per argument),
// `expectedOutput` = one JSON value. The candidate only writes the solution method.

export const RESULT_MARKER = "@@RESULT@@";

export type RunnerLanguage = "python" | "cpp" | "javascript";

export interface CppParam { type: string; name: string }
export interface CppSignature { returns: string; method: string; params: CppParam[] }

const CPP_TYPES = new Set(["int", "long long", "bool", "string", "double", "vector<int>", "vector<string>", "vector<vector<int>>", "vector<bool>", "vector<long long>", "vector<double>", "vector<char>", "vector<vector<char>>", "vector<vector<string>>"]);

const normalizeType = (t: string) =>
  t.replace(/\bconst\b/g, "").replace(/&/g, "").replace(/\s+/g, " ").replace(/\s*([<>,])\s*/g, "$1").trim();

/** Reads `ret method(type a, type b)` out of the first public method of the starter template. */
export function parseCppSignature(source: string): CppSignature | null {
  const m = source.match(/^\s+([\w:<>,\s&*]+?)\s+(\w+)\s*\(([^)]*)\)\s*\{/m);
  if (!m) return null;
  const params: CppParam[] = [];
  for (const raw of m[3].split(/,(?![^<]*>)/)) {
    const p = raw.trim();
    if (!p) continue;
    const pm = p.match(/^(.*?)(\w+)$/);
    if (!pm) return null;
    params.push({ type: normalizeType(pm[1]), name: pm[2] });
  }
  const sig = { returns: normalizeType(m[1]), method: m[2], params };
  const supported = CPP_TYPES.has(sig.returns) && sig.params.every((p) => CPP_TYPES.has(p.type));
  return supported ? sig : null;
}

const pythonMethodName = (source: string): string | null => {
  const m = source.match(/class\s+Solution\b[\s\S]*?\n\s+def\s+([A-Za-z]\w*)\s*\(\s*self/);
  return m ? m[1] : null;
};

const jsFunctionName = (source: string): string | null => {
  const m = source.match(/function\s+([A-Za-z_$][\w$]*)\s*\(/) || source.match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\()/);
  return m ? m[1] : null;
};

export function buildPythonProgram(userCode: string, starter: string): string | null {
  const method = pythonMethodName(starter) || pythonMethodName(userCode);
  if (!method) return null;
  return `${userCode}

import sys as _sys, json as _json
def _dayzero_main():
    _args = [_json.loads(_l) for _l in _sys.stdin.read().split("\\n") if _l.strip() != ""]
    _res = Solution().${method}(*_args)
    _sys.stdout.write("\\n${RESULT_MARKER}" + _json.dumps(_res, separators=(",", ":")) + "\\n")
_dayzero_main()
`;
}

export function buildJavaScriptProgram(userCode: string, starter: string): string | null {
  const name = jsFunctionName(starter) || jsFunctionName(userCode);
  if (!name) return null;
  return `${userCode}

;(function () {
  const lines = require("fs").readFileSync(0, "utf8").split("\\n").filter((l) => l.trim() !== "");
  const result = ${name}(...lines.map((l) => JSON.parse(l)));
  process.stdout.write("\\n${RESULT_MARKER}" + JSON.stringify(result) + "\\n");
})();
`;
}

const CPP_PRELUDE = String.raw`#include <bits/stdc++.h>
using namespace std;
namespace dayzero_json {
static string src; static size_t pos;
static void rd(string &v);
static void wr(const string &s);
static void ws() { while (pos < src.size() && isspace((unsigned char)src[pos])) pos++; }
static void rd(long long &v) { ws(); size_t n; v = stoll(src.substr(pos), &n); pos += n; }
static void rd(int &v) { long long t; rd(t); v = (int)t; }
static void rd(double &v) { ws(); size_t n; v = stod(src.substr(pos), &n); pos += n; }
static void rd(bool &v) { ws(); if (src.compare(pos, 4, "true") == 0) { v = true; pos += 4; } else { v = false; pos += 5; } }
static void rd(char &v) { string s; rd(s); v = s.empty() ? 0 : s[0]; }
static void rd(string &v) {
  ws(); v.clear(); pos++;
  while (pos < src.size() && src[pos] != '"') {
    if (src[pos] == '\\') {
      pos++; char c = src[pos++];
      if (c == 'n') v += '\n'; else if (c == 't') v += '\t'; else if (c == 'r') v += '\r';
      else if (c == 'u') { int cp = stoi(src.substr(pos, 4), nullptr, 16); pos += 4; if (cp < 0x80) v += (char)cp; else if (cp < 0x800) { v += (char)(0xC0 | (cp >> 6)); v += (char)(0x80 | (cp & 0x3F)); } else { v += (char)(0xE0 | (cp >> 12)); v += (char)(0x80 | ((cp >> 6) & 0x3F)); v += (char)(0x80 | (cp & 0x3F)); } }
      else v += c;
    } else v += src[pos++];
  }
  pos++;
}
template <class T> static void rd(vector<T> &v) {
  ws(); v.clear(); pos++; ws();
  if (src[pos] == ']') { pos++; return; }
  while (true) { T x{}; rd(x); v.push_back(x); ws(); if (src[pos] == ',') { pos++; continue; } pos++; break; }
}
template <class T> static T parse(const string &line) { src = line; pos = 0; T v{}; rd(v); return v; }
static void wr(long long v) { cout << v; }
static void wr(int v) { cout << v; }
static void wr(double v) { ostringstream o; o << setprecision(12) << v; cout << o.str(); }
static void wr(bool v) { cout << (v ? "true" : "false"); }
static void wr(char v) { string s(1, v); wr(s); }
static void wr(const string &s) {
  cout << '"';
  for (unsigned char c : s) {
    if (c == '"') cout << "\\\""; else if (c == '\\') cout << "\\\\"; else if (c == '\n') cout << "\\n";
    else if (c == '\t') cout << "\\t"; else if (c == '\r') cout << "\\r";
    else if (c < 0x20) { char b[8]; snprintf(b, sizeof b, "\\u%04x", c); cout << b; }
    else cout << (char)c;
  }
  cout << '"';
}
template <class T> static void wr(const vector<T> &v) { cout << '['; for (size_t i = 0; i < v.size(); i++) { if (i) cout << ','; wr(v[i]); } cout << ']'; }
static void wr(const vector<bool> &v) { cout << '['; for (size_t i = 0; i < v.size(); i++) { if (i) cout << ','; wr((bool)v[i]); } cout << ']'; }
}
`;

export function buildCppProgram(userCode: string, sig: CppSignature): string {
  const decls = sig.params
    .map((p, i) => `  ${p.type} a${i} = dayzero_json::parse<${p.type}>(L[${i}]);`)
    .join("\n");
  const call = `sol.${sig.method}(${sig.params.map((_, i) => `a${i}`).join(", ")})`;
  return `${CPP_PRELUDE}
${userCode}

int main() {
  vector<string> L; string line;
  while (getline(cin, line)) if (line.find_first_not_of(" \\t\\r") != string::npos) L.push_back(line);
  if (L.size() < ${sig.params.length}) { cerr << "missing arguments" << endl; return 2; }
  Solution sol;
${decls}
  auto result = ${call};
  cout << "\\n${RESULT_MARKER}"; dayzero_json::wr(result); cout << endl;
  return 0;
}
`;
}

/** Pulls the JSON value the harness printed after the marker, ignoring anything the candidate printed. */
export function extractResult(stdout: string): string | null {
  const i = stdout.lastIndexOf(RESULT_MARKER);
  return i < 0 ? null : stdout.slice(i + RESULT_MARKER.length).trim();
}

const near = (a: number, b: number) => a === b || Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b));

function sameJson(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return near(a, b);
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
  if (a && b && typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a as object), kb = Object.keys(b as object);
    return ka.length === kb.length && ka.every((k) => sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return a === b;
}

/** True when the printed result equals the expected output, ignoring whitespace and number formatting. */
export function outputsMatch(actualRaw: string, expectedRaw: string): boolean {
  try {
    return sameJson(JSON.parse(actualRaw), JSON.parse(expectedRaw));
  } catch {
    return actualRaw.trim() === expectedRaw.trim();
  }
}

const toDoubleQuotes = (t: string) => t.replace(/'([^'"\\\n]*)'/g, '"$1"');

function normalizeOnce(text: string): string | null {
  try {
    if (text.includes("\n")) {
      const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
      lines.forEach((l) => JSON.parse(l));
      return lines.join("\n");
    }
    const args = JSON.parse("[" + text + "]") as unknown[];
    return args.map((a) => JSON.stringify(a)).join("\n");
  } catch {
    return null;
  }
}

/**
 * Turns a test-case input into the stdin the harness expects (one JSON value per line).
 * Accepts one JSON value per line, or one line of comma-separated JSON values (`[1,2], 9`);
 * some problems write strings with single quotes ('apple'), which are read as double-quoted strings.
 * Returns null when the input is none of these.
 */
export function normalizeInput(input: string): string | null {
  const text = input.trim();
  return normalizeOnce(text) ?? normalizeOnce(toDoubleQuotes(text));
}

/** Same idea for an expected output: returns it as compact JSON, or null when it is not a JSON value. */
export function normalizeExpected(expected: string): string | null {
  const text = expected.trim();
  for (const t of [text, toDoubleQuotes(text)]) {
    try { return JSON.stringify(JSON.parse(t)); } catch { /* try next form */ }
  }
  return null;
}
