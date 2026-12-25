import { expect, setDefaultTimeout, test } from "bun:test";
import { createDataDirectory, launchServer, startServer } from "@/../test/integration-test/server-process";

setDefaultTimeout(60_000);

/** Runs a script in place of the server. */
function launch(script: string) {
    return launchServer({ dataDirectory: "unused", env: process.env, command: [process.execPath, "-e", script] });
}

test("reads the port only from a whole line", async () => {
    const server = launch(`
        process.stdout.write("Listening on:  http://127.0.0.1:42");
        await Bun.sleep(100);
        process.stdout.write("123\\n");
    `);
    expect(await server.listening()).toBe(42_123);
    await server.exit();
    expect(server.output.text).toBe("Listening on:  http://127.0.0.1:42123\n");
});

test("keeps the lines of stdout and stderr in the order in which they were printed", async () => {
    const server = launch(`
        for (let line = 0; line < 200; line += 2) {
            console.log(line);
            console.error(line + 1);
        }
    `);
    expect(await server.exit()).toBe(0);
    expect(server.output.text.trim().split("\n").map(Number)).toEqual(Array.from({ length: 200 }, (_, line) => line));
});

test("fails at once with the output when a signal ends the server", async () => {
    const server = launch('console.log("starting"); process.kill(process.pid, "SIGKILL");');
    const startedAt = Date.now();
    expect(await server.listening().then(() => "listening", String)).toContain("exited with SIGKILL:\nstarting\n");
    expect(Date.now() - startedAt).toBeLessThan(15_000);
}, 40_000);

test("reads the port although the environment hides that log line or asks for JSON", async () => {
    const { directory } = createDataDirectory();
    await using server = startServer(directory, {
        env: { IGLO_MONITOR_HIDE_LOG: "info_server", IGLO_MONITOR_LOG_FORMAT: "json" },
    });
    expect(await server.listening()).toBeGreaterThan(0);
}, 40_000);
