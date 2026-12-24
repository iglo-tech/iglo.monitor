import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import webpush from "web-push";
import { stubCertificate } from "@/../test/integration-test/contracts/outbound-stub";
import { endAppriseAtStop } from "@/server/apprise-program";
import httpClient, { setDefaults } from "@/server/http-client";
import { sendNotification } from "@/server/notification-provider-registry";
import Apprise from "@/server/notification-providers/apprise";
import Cellsynt from "@/server/notification-providers/cellsynt";
import Webpush from "@/server/notification-providers/Webpush";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "unconfirmed-delivery-"));
const pids = path.join(directory, "pids");
const originalPath = process.env.PATH;

afterEach(() => {
    process.env.PATH = originalPath;
    setDefaults({ timeout: 300_000 });
});

afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

interface Configured {
    type: string;
    appriseURL?: string;
    subscription?: { endpoint: string; keys: { p256dh: string; auth: string } };
}

const send = (provider: Apprise | Cellsynt | Webpush, notification: Configured) =>
    sendNotification({ get: async () => provider }, notification, "Contract Testing");

/** The error of a delivery as the owner sees it. */
const failureOf = (delivery: Promise<unknown>) => delivery.then(() => "delivered", String);

/** Puts this shell script on the PATH as `apprise`. */
function fakeApprise(script: string) {
    fs.writeFileSync(path.join(directory, "apprise"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    process.env.PATH = `${directory}:${originalPath}`;
}

const apprise = () => send(new Apprise({}), { type: "apprise", appriseURL: "json://user:hunter2secret@target.test" });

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

async function expectNothingLeft() {
    const started = fs.readFileSync(pids, "utf8").trim().split(" ").map(Number);
    expect(started).toHaveLength(2);
    await Bun.sleep(100);
    expect(started.filter(isRunning)).toEqual([]);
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
        fakeApprise('echo "WARNING - Cannot send to $3" >&2; exit 1');
        expect(await failureOf(apprise())).toBe("Error: Apprise failed with exit code 1");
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
        setDefaults({ timeout: 500 });
        expect(await failureOf(apprise())).toContain("Apprise did not finish in time");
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
        expect(await failureOf(send(new Cellsynt({}), { type: "Cellsynt" }))).toContain(
            "Cellsynt did not confirm the message"
        );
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
        const settings = {
            get: async (name: string) => (name === "webpushPublicVapidKey" ? keys.publicKey : keys.privateKey),
        };
        const browser = crypto.createECDH("prime256v1");
        const subscription = {
            endpoint: `https://127.0.0.1:${service.port}/push`,
            keys: {
                p256dh: browser.generateKeys("base64url"),
                auth: crypto.randomBytes(16).toString("base64url"),
            },
        };
        expect(await failureOf(send(new Webpush(settings), { type: "Webpush", subscription }))).toContain(
            "Socket timeout"
        );
    } finally {
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = trusted ?? "1";
        await service.stop(true);
    }
});
