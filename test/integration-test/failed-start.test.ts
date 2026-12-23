import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createDataDirectory, freePort, startServer } from "@/../test/integration-test/server-process";

const reason = "HTTPS needs a file path in both --ssl-key and --ssl-cert (or their environment variables).";

// The order inside one stream is fixed, but not between stdout and stderr.
const expectInOrder = (text: string, parts: Array<string>) => {
    const positions = parts.map((part) => text.indexOf(part));
    expect(positions).not.toContain(-1);
    expect(positions).toEqual(Array.from(positions).sort((a, b) => a - b));
};

test.concurrent("a failed start prints the reason, stops the server and repeats the reason", async () => {
    const { directory } = createDataDirectory();
    await using server = startServer(directory, freePort(), {
        args: ["--ssl-key=key.pem"],
        env: { IGLO_MONITOR_LOG_FORMAT: undefined, IGLO_MONITOR_HIDE_LOG: undefined },
    });

    expect(await server.exit()).toBe(1);
    expectInOrder(server.output.text, ["Data Dir:", reason, "Shutdown requested", "Graceful shutdown successful!"]);
    expectInOrder(server.output.text, [
        "If you keep encountering errors, please report to",
        "Stopped by a failure\nServerStartError: The server did not start",
        `[cause]: ListenerTlsError: ${reason}`,
    ]);
    expect(fs.readFileSync(path.join(directory, "error.log"), "utf8")).toMatch(
        /^\[[\d :-]{19}\] \{\n {2}_tag: 'ListenerTlsError',\n {2}message: 'HTTPS needs a file path in both .*'\n\}\n$/
    );
}, 40_000);

test.concurrent("a failed start in the JSON format ends with a JSON line", async () => {
    const { directory } = createDataDirectory();
    await using server = startServer(directory, freePort(), {
        args: ["--ssl-key=key.pem"],
        env: { IGLO_MONITOR_LOG_FORMAT: "json", IGLO_MONITOR_HIDE_LOG: undefined },
    });

    expect(await server.exit()).toBe(1);
    const lines = server.output.text.trim().split("\n");
    expect(lines.filter((line) => line.startsWith('{"time"')).at(-1)).toContain(`[cause]: ListenerTlsError: ${reason}`);
    // Bug #306
    expect(lines).toContain('  _tag: "ListenerTlsError",');
}, 40_000);
