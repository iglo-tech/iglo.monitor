/* oxlint-disable typescript/await-thenable -- Bun's types do not say that a `rejects` matcher returns a promise. */
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import {
    median,
    parseFootprintBytes,
    parseReadyLine,
    parseRssKb,
    runTrial,
    variants,
} from "@/../scripts/benchmark/startup-memory";

const decoder = new TextDecoder();

async function waitForProcessStopped(pid: number, timeoutMs = 1500) {
    const deadline = Date.now() + timeoutMs;
    let lastState = "unknown";

    while (Date.now() < deadline) {
        let result;
        try {
            result = Bun.spawnSync(["ps", "-o", "state=", "-p", String(pid)]);
        } catch {
            result = null;
        }
        const state = result ? decoder.decode(result.stdout).trim().split(/\s+/)[0] || "" : "";

        if (!result || result.exitCode !== 0 || !state) {
            try {
                process.kill(pid, 0);
            } catch {
                return;
            }
        } else if (state.startsWith("Z")) {
            return;
        } else {
            lastState = state;
        }

        await Bun.sleep(Math.min(25, Math.max(1, deadline - Date.now())));
    }

    throw new Error(`Process ${pid} remained running after ${timeoutMs}ms (state=${lastState}).`);
}

describe("startup memory benchmark harness", () => {
    test("application variants use process-group cleanup", () => {
        for (const name of ["source-backend", "compiled-binary"]) {
            expect(variants.find((variant) => variant.name === name)?.processGroup).toBe(true);
        }
    });

    test("parses readiness and external memory samples", () => {
        expect(parseReadyLine('{"event":"ready","synthetic":{}}')).toEqual({ event: "ready", synthetic: {} });
        expect(parseReadyLine("not json")).toBeNull();
        expect(parseRssKb(" 123456\n")).toBe(123_456);
        expect(parseRssKb("RSS unavailable")).toBeNull();
        expect(parseFootprintBytes("Physical footprint: 1.5M")).toBe(1.5 * 1024 * 1024);
        expect(median([3, 1, 2])).toBe(2);
        expect(median([4, 1, 3, 2])).toBe(2.5);
        expect(() => void median([])).toThrow("without values");
    });

    test("runTrial cleans up the child process and fresh data directory", async () => {
        const result = await runTrial({
            name: "lifecycle",
            command: () => [process.execPath, "-e", 'console.log("READY"); setInterval(() => {}, 1000);'],
            readiness: () => ({ kind: "stdout", marker: "READY" }),
            warmupMs: 1,
            timeoutMs: 2000,
            measureMetrics: false,
        });

        expect(result.readinessMs).toBeGreaterThanOrEqual(0);
        expect(fs.existsSync(result.dataDir)).toBe(false);
    });

    test("runTrial reports a process that exits before readiness", async () => {
        await expect(
            runTrial({
                name: "start-error",
                command: () => [process.execPath, "-e", 'console.error("startup failed"); process.exit(7);'],
                readiness: () => ({ kind: "stdout", marker: "READY" }),
                timeoutMs: 2000,
            })
        ).rejects.toThrow("Process exited before readiness");
    });

    test("runTrial reports a readiness timeout and still cleans up", async () => {
        await expect(
            runTrial({
                name: "timeout",
                command: () => [process.execPath, "-e", "setInterval(() => {}, 1000);"],
                readiness: () => ({ kind: "stdout", marker: "READY" }),
                timeoutMs: 50,
                measureMetrics: false,
            })
        ).rejects.toThrow("Readiness timed out");
    });

    test(
        "runTrial force-kills a SIGTERM-ignoring process and its child",
        async () => {
            const childScript = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);';
            const parentScript = `
            const child = Bun.spawn([${JSON.stringify(process.execPath)}, "-e", ${JSON.stringify(childScript)}], {
                stdio: ["ignore", "ignore", "ignore"],
            });
            console.log("READY CHILD=" + child.pid);
            process.on("SIGTERM", () => {});
            setInterval(() => {}, 1000);
        `;

            const result = await runTrial({
                name: "sigterm-ignored",
                command: () => [process.execPath, "-e", parentScript],
                readiness: () => ({ kind: "stdout", marker: "READY" }),
                warmupMs: 1,
                timeoutMs: 2000,
                processGroup: true,
                measureMetrics: false,
            });

            const childPid = Number(/CHILD=(\d+)/.exec(String(result.stdout))?.[1]);
            expect(result).toHaveProperty("forcedKill", true);
            expect(Number.isInteger(childPid)).toBe(true);
            await waitForProcessStopped(childPid);
        },
        { timeout: 15_000 }
    );
});
