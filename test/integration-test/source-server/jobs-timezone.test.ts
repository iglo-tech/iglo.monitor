import { Database } from "bun:sqlite";
import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ContractServer, until } from "@/../test/integration-test/contracts/harness";
import { createDataDirectory, startServer } from "@/../test/integration-test/server-process";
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

const environmentFor = (file: string) => ({
    BUN_OPTIONS: `--preload=${path.join(import.meta.dirname, "preload-jobs.ts")}`,
    TEST_JOBS: file,
});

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
        env: environmentFor(file),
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

test.each([
    ["+02:00", "Etc/GMT-2"],
    ["+05:30", "UTC"],
])("a server with the stored timezone %s starts its jobs in %s and then the rest", async (stored, used) => {
    const { directory, databasePath } = createDataDirectory();
    {
        using db = new Database(databasePath);
        db.run("INSERT INTO setting (key, value) VALUES ('serverTimezone', ?)", [JSON.stringify(stored)]);
    }
    const file = path.join(directory, "jobs");
    fs.writeFileSync(file, "");
    // The tunnel is the last thing that starts. Its program is not found, so nothing connects anywhere.
    await using server = startServer(directory, {
        env: { ...environmentFor(file), TZ: "", PATH: directory, IGLO_MONITOR_CLOUDFLARED_TOKEN: "test" },
    });
    await server.waitFor("Start cloudflared");
    expect(fs.readFileSync(file, "utf8").trim().split("\n")).toEqual(each("start", used));
    expect(server.output.text.includes(`because they cannot use the timezone ${stored}`)).toBe(used === "UTC");
});

test("no background job starts once the server stops, also while the monitors are still starting", async () => {
    // The jobs would follow 300 to 1000 ms after the monitor, and the server takes at least 2 s to stop.
    const { directory } = createDataDirectory(1);
    const file = path.join(directory, "jobs");
    fs.writeFileSync(file, "");
    await using server = startServer(directory, { env: environmentFor(file) });
    await server.listening();
    server.child.kill("SIGTERM");
    expect(await server.exit()).toBe(0);
    expect(fs.readFileSync(file, "utf8")).toBe("");
});

test("the background jobs run again after a snapshot is restored", async () => {
    const { directory } = createDataDirectory();
    const file = path.join(directory, "jobs");
    fs.writeFileSync(file, "");
    const lines = () => fs.readFileSync(file, "utf8").trim().split("\n");
    // Only a development server has snapshots.
    await using server = startServer(directory, {
        env: { ...environmentFor(file), NODE_ENV: "development", TZ: "UTC" },
    });
    const url = `http://127.0.0.1:${await server.listening()}/_e2e`;
    const started = each("start", "UTC");
    await until(() => lines().length >= started.length, "the jobs did not start");
    expect((await fetch(`${url}/take-sqlite-snapshot`)).status).toBe(200);
    expect((await fetch(`${url}/restore-sqlite-snapshot`)).status).toBe(200);
    expect(lines()).toEqual([...started, ...each("stop", "UTC"), ...started]);
});
