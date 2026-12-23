import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createDataDirectory, freePort, startServer } from "@/../test/integration-test/server-process";

const reason = "HTTPS needs a file path in both --ssl-key and --ssl-cert (or their environment variables).";

const lastLine = /The server did not start: HTTPS needs a file path in both .*\.$/;

// The order inside one stream is fixed, but not between stdout and stderr.
const expectInOrder = (text: string, parts: Array<string>) => {
    const positions = parts.map((part) => text.indexOf(part));
    expect(positions).not.toContain(-1);
    expect(positions).toEqual(Array.from(positions).sort((a, b) => a - b));
};

test.concurrent("a configuration error stops the server and ends with one line that says why", async () => {
    const { directory } = createDataDirectory();
    await using server = startServer(directory, freePort(), {
        args: ["--ssl-key=key.pem"],
        env: { IGLO_MONITOR_LOG_FORMAT: undefined, IGLO_MONITOR_HIDE_LOG: undefined },
    });

    expect(await server.exit()).toBe(1);
    expectInOrder(server.output.text, ["Data Dir:", "Shutdown requested", "Graceful shutdown successful!"]);
    expect(server.output.text.match(/ERROR.*/g)).toEqual([expect.stringMatching(lastLine)]);
    expect(server.output.text).not.toContain("    at ");
    expect(fs.readFileSync(path.join(directory, "error.log"), "utf8")).toMatch(
        /^\[[\d :-]{19}\] \{\n {2}_tag: 'ListenerTlsError',\n {2}message: 'HTTPS needs a file path in both .*'\n\}\n$/
    );
}, 40_000);

test.concurrent("in the JSON format that line is JSON as well", async () => {
    const { directory } = createDataDirectory();
    await using server = startServer(directory, freePort(), {
        args: ["--ssl-key=key.pem"],
        env: { IGLO_MONITOR_LOG_FORMAT: "json", IGLO_MONITOR_HIDE_LOG: undefined },
    });

    expect(await server.exit()).toBe(1);
    const lines = server.output.text.trim().split("\n");
    expect(lines.filter((line) => line.includes('"level":"error"'))).toEqual([
        expect.stringContaining(`"msg":"The server did not start: ${reason}"`),
    ]);
}, 40_000);

test.concurrent("the details are printed when the data directory is the problem", async () => {
    const { directory } = createDataDirectory();
    const file = path.join(directory, "a-file");
    fs.writeFileSync(file, "");
    await using server = startServer(directory, freePort(), {
        dataDirectory: path.join(file, "data"),
        env: { IGLO_MONITOR_LOG_FORMAT: undefined, IGLO_MONITOR_HIDE_LOG: undefined },
    });

    expect(await server.exit()).toBe(1);
    expect(server.output.text).toContain("Cannot write to error.log");
    expect(server.output.text).toContain("DataDirectoryError");
    expect(server.output.text).toMatch(/The server did not start: Cannot create the data directory: .*ENOTDIR/);
}, 40_000);
