import { afterEach, describe, expect, it, vi } from "vitest";
import { runOneOnlineCompiler } from "./onlinecompiler";

const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status, headers }));

describe("OnlineCompiler.io runner", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("passes when the printed result matches", async () => {
    vi.stubGlobal("fetch", reply({ output: "noise\n@@RESULT@@[0,1]\n", error: "", status: "success", exit_code: 0, time: "0.02" }));
    expect(await runOneOnlineCompiler("python", "code", "[2,7]\n9", "[0, 1]")).toMatchObject({ passed: true });
  });
  it("fails with the printed value when it differs", async () => {
    vi.stubGlobal("fetch", reply({ output: "@@RESULT@@[1,0]\n", status: "success", exit_code: 0, time: "0.02" }));
    expect(await runOneOnlineCompiler("python", "code", "x", "[0,1]")).toMatchObject({ passed: false, output: "[1,0]" });
  });
  it("reports a C++ compile error", async () => {
    vi.stubGlobal("fetch", reply({ output: "", error: "main.cpp:3:1: error: expected ';'", status: "error", exit_code: 1 }));
    const r = await runOneOnlineCompiler("cpp", "code", "x", "1");
    expect(r.error).toMatch(/^Compilation error/);
  });
  it("treats a spent monthly allowance as unavailable", async () => {
    vi.stubGlobal("fetch", reply({}, 429));
    expect((await runOneOnlineCompiler("python", "code", "x", "1")).error).toMatch(/unavailable/);
  });
  it("reports a slow run as a time limit, not as an outage", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(Object.assign(new Error("t"), { name: "TimeoutError" })));
    expect((await runOneOnlineCompiler("cpp", "code", "x", "1")).error).toBe("Time limit exceeded.");
  });
});
