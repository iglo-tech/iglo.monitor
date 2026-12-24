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

test.concurrent("a signal while the jobs start keeps the tunnel and the version check from starting", async () => {
    const { directory, databasePath, env, release } = prepare(0, "jobs");
    {
        using db = new Database(databasePath);
        db.run("INSERT INTO setting (key, value) VALUES ('cloudflaredTunnelToken', '\"token\"')");
    }
    // The version check writes a debug line, which production hides.
    await using server = startServer(directory, { env: { ...env, NODE_ENV: "development" } });
    await server.waitFor("The jobs start");
    server.child.kill("SIGTERM");
    await server.waitFor("The server stops");
    release("jobs");
    expect(await server.exit()).toBe(0);
    expect(server.output.text).not.toContain("Retrieving latest versions");
    expect(server.output.text).not.toContain("Start cloudflared");
}, 60_000);
