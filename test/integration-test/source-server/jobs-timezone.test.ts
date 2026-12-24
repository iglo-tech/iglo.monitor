import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ContractServer, until } from "@/../test/integration-test/contracts/harness";
import type { Client } from "@/../test/integration-test/contracts/harness";

setDefaultTimeout(60_000);

const saveSettings = async (client: Client, serverTimezone: string) => {
    expect(await client.request("setSettings", { serverTimezone }, "")).toMatchObject({ ok: true });
};

const sendFirstTimezone = async (client: Client, timezone: string) => {
    const mark = client.mark();
    client.send("initServerTimezone", timezone);
    await client.next(mark, "info");
};

const each = (action: string, timezone: string) =>
    ["14 03 * * *", "*/5 * * * *"].map((schedule) => `${action} ${schedule} ${timezone}`);

// A client cannot see the background jobs, so this check looks inside the server.
test.each([
    ["setSettings", saveSettings],
    ["initServerTimezone", sendFirstTimezone],
])("%s moves the background jobs to the new timezone", async (_, change) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-jobs-"));
    onTestFinished(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, "jobs");
    fs.writeFileSync(file, "");
    const lines = () => fs.readFileSync(file, "utf8").trim().split("\n");
    const { server, client } = await ContractServer.startWithAdmin({
        env: { BUN_OPTIONS: `--preload=${path.join(import.meta.dirname, "preload-jobs.ts")}`, TEST_JOBS: file },
    });
    await server.during(async () => {
        const started = each("start", "UTC");
        await until(() => lines().length >= started.length, "the jobs did not start");
        expect(lines()).toEqual(started);

        await change(client, "UTC");
        expect(lines()).toEqual(started);
        await change(client, "Asia/Tokyo");
        const moved = [...started, ...each("start", "Asia/Tokyo"), ...each("stop", "UTC")];
        expect(lines()).toEqual(moved);

        fs.writeFileSync(file, "");
        await server.restart();
        const restarted = [...each("stop", "Asia/Tokyo"), ...each("start", "Asia/Tokyo")];
        await until(() => lines().length >= restarted.length, "the jobs did not start again");
        expect(lines()).toEqual(restarted);
    });
});
