import { expect, test } from "bun:test";

/** Runs the lifecycle in its own process, because it owns the signal handlers and the exit code. */
async function runLifecycle(phases: Partial<Record<"start" | "afterStart" | "stop" | "layer", string>>) {
    const script = `
        import * as Effect from "effect/Effect";
        import * as Layer from "effect/Layer";
        import * as ManagedRuntime from "effect/ManagedRuntime";
        import { runApp } from "@/server/app-lifecycle";
        const stopSoon = () => setTimeout(() => process.kill(process.pid, "SIGTERM"), 50);
        runApp({
            runtime: ManagedRuntime.make(${phases.layer ?? "Layer.empty"}),
            start: async () => { ${phases.start ?? ""} },
            afterStart: async () => { ${phases.afterStart ?? "stopSoon();"} },
            stop: async () => { console.log("stopped"); ${phases.stop ?? ""} },
            reportError: (error) => console.error("reported", error),
        });
    `;
    const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
    const [output, errors, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    return { code, output, errors };
}

const fail = (message: string) => `throw new Error("${message}");`;

test.concurrent("a failed start is reported, stops the server, and exits with 1", async () => {
    const { code, output, errors } = await runLifecycle({ start: fail("port in use") });

    expect(code).toBe(1);
    expect(output).toContain("stopped");
    expect(errors).toContain("reported");
    expect(errors).toContain("port in use");
}, 20_000);

test.concurrent("a failure after the start is reported and the server keeps running", async () => {
    const { code, output, errors } = await runLifecycle({ afterStart: `stopSoon(); ${fail("no jobs")}` });

    expect(code).toBe(0);
    expect(output).toContain("Called signal: SIGTERM");
    expect(errors).toContain("no jobs");
}, 20_000);

test.concurrent.each([
    ["shutdown", { stop: fail("it broke") }],
    ["finalizer", { layer: `Layer.effectDiscard(Effect.addFinalizer(() => Effect.die(new Error("it broke"))))` }],
    ["layer", { layer: `Layer.effectDiscard(Effect.die(new Error("it broke")))` }],
])(
    "a failed %s is logged and exits with 1",
    async (_name, phases) => {
        const { code, errors } = await runLifecycle(phases);

        expect(code).toBe(1);
        expect(errors).toContain("Stopped by a failure");
        expect(errors).toContain("it broke");
    },
    20_000
);

test.concurrent("a failed start and a failed shutdown are both logged", async () => {
    const { code, errors } = await runLifecycle({ start: fail("port in use"), stop: fail("database is locked") });
    const summary = errors.slice(errors.indexOf("Stopped by a failure"));

    expect(code).toBe(1);
    expect(summary).toContain("port in use");
    expect(summary).toContain("database is locked");
}, 20_000);
