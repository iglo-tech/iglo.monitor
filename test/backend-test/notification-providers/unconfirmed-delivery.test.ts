import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import webpush from "web-push";
import { stubCertificate } from "@/../test/integration-test/contracts/outbound-stub";
import { endAppriseAtStop } from "@/server/apprise-program";
import httpClient, { setDefaults } from "@/server/http-client";
import { NotificationProviderRegistry, sendNotification } from "@/server/notification-provider-registry";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "unconfirmed-delivery-"));
const pids = path.join(directory, "pids");
const originalPath = process.env.PATH;

afterEach(() => {
    process.env.PATH = originalPath;
    setDefaults({ timeout: 300_000 });
});

afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

type Configured = {
    type: string;
    appriseURL?: string;
    subscription?: { endpoint: string; keys: { p256dh: string; auth: string } };
};

const send = (notification: Configured, settings: Record<string, string> = {}) =>
    sendNotification(
        new NotificationProviderRegistry({ get: async (name: string) => settings[name] }),
        notification,
        "Contract Testing"
    );

/** The error of a delivery as the owner sees it. */
const failureOf = (delivery: Promise<unknown>) => delivery.then(() => "delivered", String);

/** Puts this shell script on the PATH as `apprise`. */
function fakeApprise(script: string) {
    fs.writeFileSync(path.join(directory, "apprise"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    process.env.PATH = `${directory}:${originalPath}`;
}

const apprise = () => send({ type: "apprise", appriseURL: "json://user:hunter2secret@target.test" });

/** A program that never finishes and has a helper, which both write down their process. */
const HANGING = () => `sleep 60 & echo "$$ $!" > '${pids}'; wait`;

const isRunning = (pid: number) => {
    try {
        // A process that has ended but that nothing has collected yet is gone as well.
        return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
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
        setDefaults({ timeout: 2000 });
        expect(await failureOf(apprise())).toContain("Apprise did not finish in time");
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
        setDefaults({ timeout: 2000 });
        const startedAt = Date.now();
        try {
            expect(await apprise()).toBe("Sent Successfully.");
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
        setDefaults({ timeout: 4000 });
        using kill = spyOn(process, "kill");
        expect(await failureOf(apprise())).toContain("Apprise did not finish in time");
        expect(kill).toHaveBeenCalledTimes(1);
        await expectNothingLeft();
    });

    // Last, because a stop is final.
    test("a stop of the server ends a program that still delivers", async () => {
        fakeApprise(HANGING());
        fs.rmSync(pids, { force: true });
        const delivery = failureOf(apprise());
        while (!fs.existsSync(pids) || fs.readFileSync(pids, "utf8") === "") {
            await Bun.sleep(10);
        }
        endAppriseAtStop(100);
        expect(await delivery).toBe("Error: Apprise was ended because the server stops");
        await expectNothingLeft();
        expect(await failureOf(apprise())).toContain("Apprise was not started");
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
        expect(await failureOf(send({ type: "Cellsynt" }))).toContain("Cellsynt did not confirm the message");
        expect(post).toHaveBeenCalledTimes(1);
    }
);

test("Web push gives up on a push service that does not answer", async () => {
    const service = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: stubCertificate,
        idleTimeout: 0,
        fetch: () => new Promise<Response>(() => {}),
    });
    const trusted = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    try {
        setDefaults({ timeout: 500 });
        const keys = webpush.generateVAPIDKeys();
        const settings = { webpushPublicVapidKey: keys.publicKey, webpushPrivateVapidKey: keys.privateKey };
        const browser = crypto.createECDH("prime256v1");
        const subscription = {
            endpoint: `https://127.0.0.1:${service.port}/push`,
            keys: {
                p256dh: browser.generateKeys("base64url"),
                auth: crypto.randomBytes(16).toString("base64url"),
            },
        };
        expect(await failureOf(send({ type: "Webpush", subscription }, settings))).toContain(
            "The delivery did not finish in time"
        );
    } finally {
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = trusted ?? "1";
        await service.stop(true);
    }
});

test("Web push gives up on a proxy that does not answer", async () => {
    const received: Array<string> = [];
    const proxy = Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: { data: (_socket, data) => void received.push(data.toString()) },
    });
    const before = process.env.notification_proxy;
    process.env.notification_proxy = `http://127.0.0.1:${proxy.port}`;
    try {
        setDefaults({ timeout: 500 });
        const keys = webpush.generateVAPIDKeys();
        const settings = { webpushPublicVapidKey: keys.publicKey, webpushPrivateVapidKey: keys.privateKey };
        const browser = crypto.createECDH("prime256v1");
        const subscription = {
            endpoint: "https://push.test/push",
            keys: { p256dh: browser.generateKeys("base64url"), auth: crypto.randomBytes(16).toString("base64url") },
        };
        expect(await failureOf(send({ type: "Webpush", subscription }, settings))).toContain(
            "The delivery did not finish in time"
        );
        expect(received.join("")).toContain("CONNECT push.test:443");
    } finally {
        process.env.notification_proxy = before ?? "";
        proxy.stop(true);
    }
});
