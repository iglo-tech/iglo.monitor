import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createDataDirectory, startServer } from "@/../test/integration-test/server-process";

function prepare(monitors: number, ...held: Array<string>) {
    const { directory, databasePath } = createDataDirectory(monitors);
    for (const name of held) {
        fs.writeFileSync(path.join(directory, name), "");
    }
    const env = {
        BUN_OPTIONS: `--preload=${path.join(import.meta.dirname, "preload-held-start.ts")}`,
        TEST_HOLD: directory,
        // Without programs, so that no tunnel can start.
        PATH: "",
    };
    return { directory, databasePath, env, release: (name: string) => fs.rmSync(path.join(directory, name)) };
}

test.concurrent("no monitor starts after the signal, also before the running ones are stopped", async () => {
    const { directory, env, release } = prepare(20, "stop");
    await using server = startServer(directory, { env });
    await server.waitFor("A monitor starts");
    server.child.kill("SIGTERM");
    await server.waitFor("The server stops");
    // The next monitors would follow 300 to 1000 ms after each other.
    await Bun.sleep(2500);
    const [, afterSignal] = server.output.text.split("The server stops");
    expect(afterSignal).not.toContain("A monitor starts");
    release("stop");
    expect(await server.exit()).toBe(0);
}, 60_000);

function prepareWithTunnel(...held: Array<string>) {
    const prepared = prepare(0, ...held);
    using db = new Database(prepared.databasePath);
    db.run("INSERT INTO setting (key, value) VALUES ('cloudflaredTunnelToken', '\"token\"')");
    return prepared;
}

test.concurrent("the version check and then the tunnel start after the jobs", async () => {
    const { directory, env } = prepareWithTunnel();
    await using server = startServer(directory, { env });
    await server.waitFor("Start cloudflared");
    const { text } = server.output;
    const starts = ["The jobs start", "The version check starts", "Start cloudflared"].map((start) =>
        text.indexOf(start)
    );
    expect(starts).not.toContain(-1);
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
}, 60_000);

test.concurrent("a signal while the jobs start keeps the tunnel and the version check from starting", async () => {
    const { directory, env, release } = prepareWithTunnel("jobs");
    await using server = startServer(directory, { env });
    await server.waitFor("The jobs start");
    server.child.kill("SIGTERM");
    await server.waitFor("The server stops");
    release("jobs");
    expect(await server.exit()).toBe(0);
    expect(server.output.text).not.toContain("The version check starts");
    expect(server.output.text).not.toContain("Start cloudflared");
}, 60_000);
