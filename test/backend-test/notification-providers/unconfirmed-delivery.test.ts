import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import { runApprise } from "@/server/apprise-program";
import { CurrentDelivery } from "@/server/notifications/delivery-failed";
import httpClient from "@/server/http-client";
import { sendNotification } from "@/server/notification-provider-registry";
import { testRegistry } from "@/../test/notification-registry";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "unconfirmed-delivery-"));
const pids = path.join(directory, "pids");
const originalPath = process.env.PATH;

afterEach(() => {
    process.env.PATH = originalPath;
});

afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

/** The error of a delivery as the owner sees it. */
const failureOf = (delivery: Promise<unknown>) => delivery.then(() => "delivered", String);

/** Puts this shell script on the PATH as `apprise`. */
function fakeApprise(script: string) {
    fs.writeFileSync(path.join(directory, "apprise"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    process.env.PATH = `${directory}:${originalPath}`;
}

const apprise = (timeout?: number) =>
    sendNotification(
        testRegistry({ timeout }),
        { type: "apprise", appriseURL: "json://user:hunter2secret@target.test" },
        "Contract Testing"
    );

/** A program that never finishes and has a helper, which both write down their process. */
const HANGING = () => `sleep 60 & echo "$$ $!" > '${pids}'; wait`;

const isRunning = (pid: number) => {
    try {
        // A process that has ended (Z) or is being removed at this moment (X) is gone as well.
        return !/\) [ZX] /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
        return false;
    }
};

/** A killed process is gone a moment later, or a few on a busy machine. */
async function expectGone(started: Array<number>) {
    const deadline = Date.now() + 10_000;
    while (started.some(isRunning) && Date.now() < deadline) {
        await Bun.sleep(50);
    }
    expect(started.filter(isRunning)).toEqual([]);
}

async function expectNothingLeft() {
    const started = fs.readFileSync(pids, "utf8").trim().split(" ").map(Number);
    expect(started).toHaveLength(2);
    await expectGone(started);
}

describe("Apprise", () => {
    test("a delivery that the service refuses fails with the reason", async () => {
        fakeApprise(
            'echo "INFO - Notifying 1 service(s)."; echo "WARNING - Failed to send JSON POST notification: error=403."; exit 1'
        );
        expect(await failureOf(apprise())).toContain(
            "Apprise failed with exit code 1: WARNING - Failed to send JSON POST notification: error=403."
        );
    });

    test("a reason that repeats the target is left out", async () => {
        // The target is the last argument.
        fakeApprise('for last in "$@"; do :; done; echo "WARNING - Cannot send to $last" >&2; exit 1');
        expect(await failureOf(apprise())).toBe("Error: Apprise failed with exit code 1");
    });

    test("the target is passed after the end of the options", async () => {
        const log = path.join(directory, "arguments");
        fakeApprise(`printf '%s\\n' "$@" > '${log}'`);
        await apprise();
        expect(fs.readFileSync(log, "utf8").trim().split("\n").slice(-2)).toEqual([
            "--",
            "json://user:hunter2secret@target.test",
        ]);
    });

    test("an error that is logged fails the delivery also with exit code 0", async () => {
        fakeApprise('echo "ERROR - Unparseable URL"; exit 0');
        expect(await failureOf(apprise())).toBe("Error: Apprise reported an error: ERROR - Unparseable URL");
    });

    test("an error late in a long output is noticed", async () => {
        fakeApprise('yes "DEBUG - still busy" | head -c 30000000; echo; echo "ERROR - gave up"');
        expect(await failureOf(apprise())).toContain("Apprise reported an error: ERROR - gave up");
    });

    test("an error late in a long line is noticed", async () => {
        fakeApprise(String.raw`head -c 1000000 /dev/zero | tr "\0" x; echo " ERROR"`);
        expect(await failureOf(apprise())).toBe("Error: Apprise reported an error");
    });

    test("an error that is only on the error output is noticed", async () => {
        fakeApprise('echo "ERROR - Unparseable URL" >&2; exit 0');
        expect(await failureOf(apprise())).toBe("Error: Apprise reported an error: ERROR - Unparseable URL");
    });

    test("an error that arrives in two parts of a long line is noticed", async () => {
        // The first part is over the limit of a line and ends within the word.
        fakeApprise(
            String.raw`long=$(head -c 3000 /dev/zero | tr "\0" x); printf "%s ERR" "$long"; sleep 0.5; echo "OR"`
        );
        expect(await failureOf(apprise())).toBe("Error: Apprise reported an error");
    });

    test("the timer of the limit ends with the delivery", async () => {
        fakeApprise("exit 0");
        const limit = 123_456;
        const timers: Array<ReturnType<typeof setTimeout> | undefined> = [];
        const start = globalThis.setTimeout;
        using _started = spyOn(globalThis, "setTimeout").mockImplementation(
            Object.assign((...sent: Parameters<typeof start>) => {
                const timer = start(...sent);
                if (sent[1] === limit) {
                    timers.push(timer);
                }
                return timer;
            }, start)
        );
        using clear = spyOn(globalThis, "clearTimeout");
        expect(await apprise(limit)).toBe("Sent Successfully.");
        expect(timers).toHaveLength(1);
        expect(clear.mock.calls.map(([timer]) => timer)).toContain(timers[0]);
    });

    test("a helper that is left after the program ends is ended", async () => {
        fakeApprise(`sleep 60 >/dev/null 2>&1 & echo "$$ $!" > '${pids}'`);
        expect(await apprise()).toBe("Sent Successfully.");
        await expectNothingLeft();
    });

    test("helpers that are still being started at the time limit are ended too", async () => {
        fs.rmSync(pids, { force: true });
        // One helper every 200 ms, for longer than the limit.
        fakeApprise(
            `i=0; while [ $i -lt 30 ]; do sleep 60 & echo $! >> '${pids}'; sleep 0.2; i=$((i + 1)); done; wait`
        );
        expect(await failureOf(apprise(2000))).toContain("Apprise did not finish in time");
        const started = fs.readFileSync(pids, "utf8").trim().split("\n").map(Number);
        expect(started.length).toBeGreaterThan(1);
        expect(started.length).toBeLessThan(30);
        await expectGone(started);
    });

    test("an output that cannot be given up does not reach the server as an unhandled rejection", async () => {
        fakeApprise("exit 0");
        using cancel = spyOn(ReadableStreamDefaultReader.prototype, "cancel").mockImplementation(async () => {
            throw new TypeError("The stream has failed");
        });
        expect(await apprise()).toBe("Sent Successfully.");
        await Bun.sleep(50);
        expect(cancel).toHaveBeenCalled();
    });

    test("a helper in its own session cannot hold the delivery past the time limit", async () => {
        // The program ends only when the helper has left its group.
        fs.rmSync(pids, { force: true });
        fakeApprise(
            `setsid sh -c 'echo $$ > "${pids}"; exec sleep 60' & while [ ! -s '${pids}' ]; do sleep 0.05; done`
        );
        const startedAt = Date.now();
        try {
            expect(await apprise(2000)).toBe("Sent Successfully.");
            expect(Date.now() - startedAt).toBeLessThan(20_000);
        } finally {
            // Out of reach of the app, so the test ends it.
            process.kill(Number(fs.readFileSync(pids, "utf8")), "SIGKILL");
        }
    }, 30_000);

    test("an exit of the server ends a program that still delivers", async () => {
        fakeApprise(HANGING());
        fs.rmSync(pids, { force: true });
        const server = Bun.spawn([process.execPath, path.join(import.meta.dir, "apprise-exit-process.ts"), pids], {
            // Without `noOrphans` of `bunfig.toml`, which would end the program without the app's doing.
            env: { ...process.env, BUN_FEATURE_FLAG_NO_ORPHANS: "0" },
            cwd: directory,
        });
        expect(await server.exited).toBe(0);
        await expectNothingLeft();
    });

    test("success is the exit code 0", async () => {
        fakeApprise("exit 0");
        expect(await apprise()).toBe("Sent Successfully.");
    });

    test("a program that is ended by a signal has not delivered", async () => {
        fakeApprise("echo Notifying; kill -TERM $$");
        expect(await failureOf(apprise())).toContain("Apprise was ended by SIGTERM");
    });

    test("a program that is not installed has not delivered", async () => {
        process.env.PATH = path.join(directory, "empty");
        expect(await failureOf(apprise())).toContain("Apprise is not installed");
    });

    test("the time limit ends the program and its helpers", async () => {
        fakeApprise(HANGING());
        // Enough for the program to start and write its processes down, also on a busy machine.
        using kill = spyOn(process, "kill");
        expect(await failureOf(apprise(4000))).toContain("Apprise did not finish in time");
        expect(kill).toHaveBeenCalledTimes(1);
        await expectNothingLeft();
    });

    test("an interruption ends a program that still delivers", async () => {
        fakeApprise(HANGING());
        fs.rmSync(pids, { force: true });
        const interruption = new AbortController();
        const delivery = failureOf(
            Effect.runPromise(
                runApprise([], 300_000).pipe(
                    Effect.provideService(CurrentDelivery, {
                        notification: {},
                        message: "",
                        monitor: null,
                        heartbeat: null,
                        proxy: undefined,
                    })
                ),
                { signal: interruption.signal }
            )
        );
        while (!fs.existsSync(pids) || fs.readFileSync(pids, "utf8") === "") {
            await Bun.sleep(10);
        }
        interruption.abort();
        expect(await delivery).toContain("interrupted");
        await expectNothingLeft();
    });
});

test.each(["", "Unknown request", "<html>Maintenance</html>"])(
    "Cellsynt: the answer %p is not a success",
    async (data) => {
        using post = spyOn(httpClient, "post").mockResolvedValue({
            data,
            status: 200,
            statusText: "OK",
            headers: new Headers(),
            url: "",
            request: null,
        });
        const delivery = sendNotification(testRegistry(), { type: "Cellsynt" }, "Contract Testing");
        expect(await failureOf(delivery)).toContain("Cellsynt did not confirm the message");
        expect(post).toHaveBeenCalledTimes(1);
    }
);
