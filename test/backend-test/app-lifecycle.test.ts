import { expect, test } from "bun:test";

const script = `
    import { runApp } from "@/server/app-lifecycle";
    import { makeAppRuntime } from "@/server/app-runtime";
    const runtime = makeAppRuntime({
        store: { exec: async () => {}, getAll: async () => [] },
        settings: { get: async () => null, set: async () => {} },
        heartbeatData: { reset() {} },
    });
    runApp({
        runtime,
        start: async () => { process.kill(process.pid, "SIGTERM"); },
        stop: async () => { throw new Error("database is locked"); },
        onStartError: console.error,
    });
`;

test("a failed shutdown is logged and exits with 1", async () => {
    const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
    const [errors, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);

    expect(code).toBe(1);
    expect(errors).toContain("Shutdown failed");
    expect(errors).toContain("database is locked");
}, 20_000);
