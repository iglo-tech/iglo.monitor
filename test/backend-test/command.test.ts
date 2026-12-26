import { afterAll, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCommand } from "@/server/command";

/** Becomes a program that never ends, after it has written its process ID to the file that it is given. */
const HANG = 'echo $$ > "$1"; exec sleep 30';

const directories: Array<string> = [];
const pidFile = () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-command-"));
    directories.push(directory);
    return path.join(directory, "pid");
};
afterAll(() => {
    for (const directory of directories) {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
const isRunning = (pid: number) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};

test("returns what a program printed and how it ended", async () => {
    const run = runCommand("sh", ["-c", "echo out; echo err >&2; exit 3"], 5000);
    expect(await Effect.runPromise(run)).toEqual({ code: 3, stdout: "out\n", stderr: "err\n" });
});

test("kills a program that takes longer than its time limit", async () => {
    const file = pidFile();
    const { code } = await Effect.runPromise(runCommand("sh", ["-c", HANG, "sh", file], 3000));
    expect(code).toBe(137);
    expect(isRunning(Number(fs.readFileSync(file, "utf8")))).toBe(false);
});

test("an interruption ends only after the program is gone", async () => {
    const file = pidFile();
    const fiber = Effect.runFork(runCommand("sh", ["-c", HANG, "sh", file], 60_000));
    while (!fs.existsSync(file) || !fs.readFileSync(file, "utf8").endsWith("\n")) {
        await Bun.sleep(5);
    }
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(isRunning(Number(fs.readFileSync(file, "utf8")))).toBe(false);
});

test("fails with what was thrown for a program that does not exist", async () => {
    const run = runCommand("iglo-monitor-no-such-program", [], 5000);
    const { message } = await Effect.runPromise(Effect.flip(run));
    expect(message).toContain("iglo-monitor-no-such-program");
});
