import { expect, test } from "@playwright/test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createManualMonitor, login, selectAffectedMonitor, restoreSqliteSnapshot } from "../util-test";
import { dataDir, url as serverUrl } from "../../../config/playwright.config";

const errorLogPath = path.join(dataDir, "error.log");
const snapshotPath = path.join(dataDir, "kuma.db.e2e-snapshot");

function readErrorLog() {
    return fs.existsSync(errorLogPath) ? fs.readFileSync(errorLogPath, "utf8") : "";
}

async function startHeartbeatBarrier() {
    let blocked = true;
    const { promise: dropped, resolve: drop } = Promise.withResolvers<void>();
    const { promise: arrived, resolve: arrive } = Promise.withResolvers<void>();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const answer = async (response: http.ServerResponse) => {
        arrive();
        response.on("close", () => {
            if (blocked) {
                drop();
            }
        });
        if (blocked) {
            await released;
        }
        response.writeHead(200, { "Content-Type": "text/plain" });
        response.end("heartbeat released");
    };
    const server = http.createServer((_request, response) => void answer(response));
    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });

    const address = server.address();
    if (address === null || typeof address === "string") {
        throw new Error("The server has no port.");
    }

    return {
        arrived,
        dropped,
        release() {
            blocked = false;
            release();
        },
        url: `http://127.0.0.1:${address.port}`,
        close: () =>
            new Promise<void>((resolve) => {
                server.close(() => resolve());
            }),
    };
}

function storedHeartbeats() {
    const query = spawnSync(
        "bun",
        [
            "-e",
            'import { Database } from "bun:sqlite"; const db = new Database(process.argv[1], { readonly: true }); process.stdout.write(String(db.query("SELECT COUNT(*) AS n FROM heartbeat").get().n)); db.close();',
            path.join(dataDir, "kuma.db"),
        ],
        { encoding: "utf8" }
    );
    expect(query.status, query.stderr).toBe(0);
    return Number(query.stdout);
}

async function snapshotPhase() {
    const response = await fetch(`${serverUrl}/_e2e/sqlite-snapshot-state`);
    if (!response.headers.get("content-type")?.includes("application/json")) {
        return "missing";
    }
    const { phase }: { phase: string } = await response.json();
    return phase;
}

const localDateTime = (offsetMinutes: number) => {
    const value = new Date(Date.now() + offsetMinutes * 60_000);
    return new Date(value.getTime() - value.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

test.describe("SQLite E2E snapshot isolation", () => {
    test.beforeEach(async () => {
        const response = await restoreSqliteSnapshot();
        expect(response.ok).toBe(true);
    });

    test("ends an active heartbeat check and reloads runtime state before responding", async ({ page }) => {
        const barrier = await startHeartbeatBarrier();
        const pageErrors: Array<string> = [];
        const consoleErrors: Array<string> = [];
        page.on("pageerror", (error) => pageErrors.push(error.message));
        page.on("console", (message) => {
            if (message.type() === "error") {
                consoleErrors.push(message.text());
            }
        });
        const errorsBefore = readErrorLog();

        try {
            const monitorName = "Snapshot maintenance target";
            await page.goto("./dashboard");
            await login(page);
            await createManualMonitor(page, monitorName);
            await page.goto("./add-maintenance");
            await page.locator("#name").fill("Snapshot timer maintenance");
            await page.locator("#strategy").selectOption("single");
            await selectAffectedMonitor(page, monitorName);
            await page.locator("input[type='datetime-local']").nth(0).fill(localDateTime(5));
            await page.locator("input[type='datetime-local']").nth(1).fill(localDateTime(10));
            await page.locator("#monitor-submit-btn").click();
            await page.waitForURL("/maintenance");

            await page.goto("./add");
            await page.getByTestId("monitor-type-select").selectOption("http");
            await page.getByTestId("friendly-name-input").fill("Snapshot barrier monitor");
            await page.getByTestId("url-input").fill(barrier.url);
            await page.getByTestId("save-button").click();
            await page.waitForURL("/dashboard/*");
            await barrier.arrived;

            // The target stays silent: a stop of the monitor ends its check instead of waiting for it.
            const restorations = Array.from({ length: 5 }, () => restoreSqliteSnapshot());
            expect((await Promise.all(restorations)).every((response) => response.ok)).toBe(true);
            expect(await snapshotPhase()).toBe("idle");
            // The old check has let go of its request, so it has no answer that it could still store.
            await barrier.dropped;
            barrier.release();
            expect(storedHeartbeats()).toBe(0);

            await page.goto("./dashboard");
            await login(page);
            await expect(page.getByText("Snapshot barrier monitor", { exact: true })).toHaveCount(0);

            await page.goto("./maintenance");
            await expect(page.getByText("Snapshot timer maintenance", { exact: true })).toHaveCount(0);

            await page.goto("./add");
            await page.getByTestId("monitor-type-select").selectOption("manual");
            await page.getByTestId("friendly-name-input").fill("Monitor after snapshot restore");
            await page.getByTestId("save-button").click();
            await page.waitForURL("/dashboard/*");
            await expect(page.getByText("Monitor after snapshot restore", { exact: true })).toBeVisible();

            expect(readErrorLog()).toBe(errorsBefore);
            expect(pageErrors).toEqual([]);
            expect(consoleErrors).toEqual([]);
        } finally {
            barrier.release();
            await barrier.close();
        }
    });

    test("serializes 100 concurrent restores without backend errors", async () => {
        const errorsBefore = readErrorLog();
        const responses: Array<Response> = [];

        for (let batch = 0; batch < 20; batch++) {
            responses.push(...(await Promise.all(Array.from({ length: 5 }, () => restoreSqliteSnapshot()))));
        }

        expect(responses).toHaveLength(100);
        expect(responses.every((response) => response.ok)).toBe(true);
        expect(await Promise.all(responses.map((response) => response.text()))).toEqual(
            Array.from({ length: 100 }, () => "Snapshot restored.")
        );
        expect(readErrorLog()).toBe(errorsBefore);
        expect(await snapshotPhase()).toBe("idle");
    });

    test("rejects missing and invalid snapshots without taking the service down", async () => {
        const validSnapshot = fs.readFileSync(snapshotPath);
        const movedSnapshot = `${snapshotPath}.test-missing`;

        try {
            fs.renameSync(snapshotPath, movedSnapshot);
            expect((await restoreSqliteSnapshot()).status).toBe(500);
            expect((await fetch(`${serverUrl}/dashboard`)).ok).toBe(true);
            fs.renameSync(movedSnapshot, snapshotPath);

            fs.writeFileSync(snapshotPath, "not a sqlite database");
            expect((await restoreSqliteSnapshot()).status).toBe(500);
            expect((await fetch(`${serverUrl}/dashboard`)).ok).toBe(true);

            fs.writeFileSync(snapshotPath, validSnapshot);
            const malformed = spawnSync(
                "bun",
                [
                    "-e",
                    'import { Database } from "bun:sqlite"; const db = new Database(process.argv[1]); db.run("DROP TABLE setting"); db.run("CREATE TABLE setting (id INTEGER PRIMARY KEY)"); db.close();',
                    snapshotPath,
                ],
                { encoding: "utf8" }
            );
            expect(malformed.status, malformed.stderr).toBe(0);
            expect((await restoreSqliteSnapshot()).status).toBe(500);
            expect((await fetch(`${serverUrl}/dashboard`)).ok).toBe(true);
            expect(await snapshotPhase()).toBe("idle");
        } finally {
            if (fs.existsSync(movedSnapshot)) {
                fs.renameSync(movedSnapshot, snapshotPath);
            }
            fs.writeFileSync(snapshotPath, validSnapshot);
        }

        expect((await restoreSqliteSnapshot()).ok).toBe(true);
    });
});
