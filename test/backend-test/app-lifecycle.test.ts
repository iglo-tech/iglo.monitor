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

describe.each(["starting", "listening"])("a signal while %s", (phase) => {
    test.concurrent.each([
        ["SIGTERM", "quick"],
        ["SIGINT", "quick"],
        ["SIGTERM", "slow"],
    ] as const)("%s with a %s disposal exits with 0 after it", async (signal, disposal) => {
        const { code, text } = await run(phase, disposal, [["ready", signal]]);

        expect(code).toBe(0);
        expect(text).toContain(`Called signal: ${signal}`);
        expect(text.match(/dispos(ing|ed)/g)).toEqual(["disposing", "disposed"]);
    });

    test.concurrent("a failing disposal exits with 1", async () => {
        const { code } = await run(phase, "failing", [["ready", "SIGTERM"]]);

        expect(code).toBe(1);
    });

    test.concurrent.each([
        ["SIGTERM", "SIGINT", 130],
        ["SIGINT", "SIGTERM", 143],
        ["SIGTERM", "SIGTERM", 143],
    ] as const)("%s and then %s exits at once with %p", async (first, second, expected) => {
        const { code, text } = await run(phase, "slow", [
            ["ready", first],
            ["disposing", second],
        ]);

        expect(code).toBe(expected);
        expect(text.match(/dispos(ing|ed)/g)).toEqual(["disposing"]);
    });
});
