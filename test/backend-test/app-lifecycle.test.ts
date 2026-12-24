import { describe, expect, test } from "bun:test";
import path from "node:path";

const script = path.join(import.meta.dirname, "app-lifecycle-process.ts");

/** Sends each signal as soon as its text is printed, and returns the exit code with the output. */
async function run(phase: string, disposal: string, signals: Array<[string, NodeJS.Signals]>) {
    const child = Bun.spawn([process.execPath, script, phase, disposal], { stdout: "pipe", stderr: "inherit" });
    const waiting = signals.slice();
    let text = "";
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
        text += chunk;
        const [next] = waiting;
        if (next && text.includes(next[0])) {
            waiting.shift();
            child.kill(next[1]);
        }
    }
    return { code: await child.exited, text };
}

describe.each(["starting", "opening", "working", "listening"])("a signal while %s", (phase) => {
    test.concurrent.each([
        ["SIGTERM", "quick"],
        ["SIGINT", "quick"],
        ["SIGTERM", "slow"],
    ] as const)(
        "%s with a %s disposal exits with 0 after it",
        async (signal, disposal) => {
            const { code, text } = await run(phase, disposal, [["ready", signal]]);

            expect(code).toBe(0);
            expect(text).toContain(`Called signal: ${signal}`);
            expect(text.match(/dispos(ing|ed)/g)).toEqual(["disposing", "disposed"]);
        },
        20_000
    );

    test.concurrent("a failing disposal exits with 1", async () => {
        const { code } = await run(phase, "failing", [["ready", "SIGTERM"]]);

        expect(code).toBe(1);
    }, 20_000);

    test.concurrent.each([
        ["SIGTERM", "SIGINT", 130],
        ["SIGINT", "SIGTERM", 143],
        ["SIGTERM", "SIGTERM", 143],
    ] as const)(
        "%s and then %s exits at once with %p",
        async (first, second, expected) => {
            const { code, text } = await run(phase, "slow", [
                ["ready", first],
                ["disposing", second],
            ]);

            expect(code).toBe(expected);
            expect(text.match(/dispos(ing|ed)/g)).toEqual(["disposing"]);
        },
        20_000
    );
});

test.concurrent.each([
    ["opening", ["stopping"]],
    ["working", ["working", "no more work", "stopping"]],
    ["listening", ["working", "stopping"]],
])(
    "a signal while %s ends the work after the start before the server stops",
    async (phase, steps) => {
        const { text } = await run(phase, "slow", [["ready", "SIGTERM"]]);

        expect([...(text.match(/^(working|no more work|stopping)$/gm) ?? [])]).toEqual(steps);
    },
    20_000
);

describe("a signal while a failed start is cleaned up", () => {
    test.concurrent.each([
        ["SIGTERM", "stopping"],
        ["SIGINT", "stopping"],
        ["SIGTERM", "disposing"],
        ["SIGINT", "disposing"],
    ] as const)(
        "%s while it is %s lets the cleanup finish and exits with 1",
        async (signal, step) => {
            const { code, text } = await run("failed", "slow", [[step, signal]]);

            expect(code).toBe(1);
            expect(text).toContain(`Called signal: ${signal}`);
            expect(text).toContain("disposed");
            expect(text).not.toContain("working");
            expect(text).not.toContain("Graceful shutdown successful");
        },
        20_000
    );

    test.concurrent.each([
        ["SIGTERM", "SIGINT", 130, "stopping"],
        ["SIGTERM", "SIGINT", 130, "disposing"],
        ["SIGINT", "SIGTERM", 143, "disposing"],
        ["SIGTERM", "SIGTERM", 143, "disposing"],
    ] as const)(
        "%s and then %s exits at once with %p, the first one while it is %s",
        async (first, second, expected, step) => {
            const { code, text } = await run("failed", "slow", [
                [step, first],
                [`Called signal: ${first}`, second],
            ]);

            expect(code).toBe(expected);
            expect(text).not.toContain("disposed");
        },
        20_000
    );
});

/** Runs the lifecycle in its own process, because it owns the signal handlers and the exit code. */
async function runLifecycle(
    phases: Partial<Record<"start" | "afterStart" | "stop" | "layer", string>>,
    env: Record<string, string> = {}
) {
    const script = `
        import * as Effect from "effect/Effect";
        import * as Layer from "effect/Layer";
        import * as ManagedRuntime from "effect/ManagedRuntime";
        import { runApp } from "@/server/app-lifecycle";
        import { ListenerTlsError } from "@/server/listener-tls";
        import { ErrorLog } from "@/server/services/error-log";
        import { recordStartFailure } from "@/server/start-failure";
        const errorLog = Layer.succeed(ErrorLog, { append: () => Effect.void, record: () => Effect.void });
        const stopSoon = () => setTimeout(() => process.kill(process.pid, "SIGTERM"), 50);
        runApp(ManagedRuntime.make(${phases.layer ?? "Layer.empty"}), Promise.resolve({
            start: async () => { ${phases.start ?? ""} },
            afterStart: async () => { ${phases.afterStart ?? "stopSoon();"} },
            stop: [
                async () => { console.log("stopping"); ${phases.stop ?? ""} },
                async () => { console.log("stopped"); },
            ],
            reportError: (error) => console.error("reported", error),
        }));
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
        env: { ...process.env, FORCE_COLOR: undefined, NO_COLOR: undefined, ...env },
        stdout: "pipe",
        stderr: "pipe",
    });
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

test.concurrent("a failed step of the shutdown is reported at once and does not skip the next one", async () => {
    const { code, output, errors } = await runLifecycle({ stop: fail("it broke") });

    expect(code).toBe(1);
    expect(output).toMatch(/stopping\n[^]*stopped\n/);
    expect(output).not.toContain("Graceful shutdown successful");
    expect(errors).toMatch(/^reported [^]*it broke[^]*Stopped by a failure/);
}, 20_000);

test.concurrent("a failed start and a failed shutdown are both logged", async () => {
    const { code, errors } = await runLifecycle({ start: fail("port in use"), stop: fail("database is locked") });
    const summary = errors.slice(errors.indexOf("Stopped by a failure"));

    expect(code).toBe(1);
    expect(summary).toContain("port in use");
    expect(summary).toContain("database is locked");
}, 20_000);

test.concurrent.each(["", "error_server"])(
    "a configuration failure is printed once, also when a service cannot be closed, with %p hidden",
    async (hideLog) => {
        const { code, errors } = await runLifecycle(
            {
                layer: `Layer.effectDiscard(Effect.fail(new ListenerTlsError({ message: "no certificate" }))).pipe(
                    recordStartFailure,
                    Layer.provideMerge(
                        Layer.effectDiscard(Effect.addFinalizer(() => Effect.die(new Error("database is locked"))))
                    ),
                    Layer.provide(errorLog)
                )`,
            },
            { IGLO_MONITOR_HIDE_LOG: hideLog }
        );

        expect(code).toBe(1);
        expect(errors.match(/no certificate/g)).toHaveLength(1);
        expect(errors).toContain("database is locked");
    },
    20_000
);

// Closing the service takes a while and brings the signal.
const closing = `Effect.addFinalizer(() => Effect.andThen(
    Effect.sync(() => process.kill(process.pid, "SIGTERM")),
    Effect.andThen(Effect.sleep(300), Effect.sync(() => console.log("closed")))
))`;
const failures = {
    configuration: `Effect.fail(new ListenerTlsError({ message: "it broke" }))`,
    unexpected: `Effect.die(new Error("it broke"))`,
};
const failingServices = [
    // An error has to be a defect here, as in `makeDatabaseConnection`.
    {
        failure: "unexpected",
        closed: "itself",
        layer: `Layer.effectDiscard(Effect.andThen(${closing}, ${failures.unexpected})).pipe(recordStartFailure)`,
    },
    ...Object.entries(failures).flatMap(([failure, effect]) => [
        {
            failure,
            closed: "the one below it",
            layer: `Layer.effectDiscard(${effect}).pipe(
                recordStartFailure,
                Layer.provideMerge(Layer.effectDiscard(${closing}))
            )`,
        },
        {
            failure,
            closed: "the one next to it",
            layer: `Layer.merge(
                Layer.effectDiscard(${closing}),
                Layer.effectDiscard(Effect.andThen(Effect.sleep(50), ${effect})).pipe(recordStartFailure)
            )`,
        },
    ]),
];

test.concurrent.each(failingServices)(
    "a signal while a failed service closes $closed exits with 1: $failure failure",
    async ({ layer }) => {
        const { code, output, errors } = await runLifecycle({ layer: `${layer}.pipe(Layer.provide(errorLog))` });

        expect({ code, output }).toEqual({
            code: 1,
            output: expect.stringMatching(/Called signal: SIGTERM[^]*closed/),
        });
        expect(output).not.toContain("Graceful shutdown successful");
        expect(errors).toContain("it broke");
        expect(errors).not.toContain("interrupted");
    },
    20_000
);
