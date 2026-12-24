import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createDataDirectory, startServer } from "@/../test/integration-test/server-process";

const reason = "HTTPS needs a file path in both --ssl-key and --ssl-cert (or their environment variables).";

const reasonLine = /The server did not start: HTTPS needs a file path in both .*\.$/;

// The order inside one stream is fixed, but not between stdout and stderr.
const expectInOrder = (text: string, parts: Array<string>) => {
    const positions = parts.map((part) => text.indexOf(part));
    expect(positions).not.toContain(-1);
    expect(positions).toEqual(Array.from(positions).sort((a, b) => a - b));
};

test.concurrent("a configuration error stops the server and prints one line that says why", async () => {
    const { directory } = createDataDirectory();
    await using server = startServer(directory, {
        args: ["--ssl-key=key.pem"],
    });

    expect(await server.exit()).toBe(1);
    expectInOrder(server.output.text, ["iglo.monitor Version:", "Data Dir:"]);
    // The database stays as it is until the owner has corrected the option.
    expect(server.output.text).not.toMatch(/Database Type|Shutdown requested|Graceful shutdown/);
    expect(server.output.text.match(/ERROR.*/g)).toEqual([expect.stringMatching(reasonLine)]);
    expect(server.output.text).not.toContain("    at ");
    expect(fs.readFileSync(path.join(directory, "error.log"), "utf8")).toMatch(
        /^\[[\d :-]{19}\] \{\n {2}_tag: 'ListenerTlsError',\n {2}message: 'HTTPS needs a file path in both .*'\n\}\n$/
    );
}, 40_000);

test.concurrent.each(["", "json"])(
    "the reason ignores the list of hidden log lines, format %p",
    async (format) => {
        const { directory } = createDataDirectory();
        await using server = startServer(directory, {
            args: ["--ssl-key=key.pem"],
            env: { IGLO_MONITOR_LOG_FORMAT: format },
            hideLog: "error_server",
        });

        expect(await server.exit()).toBe(1);
        expect(server.output.text.match(/The server did not start: .*/g)).toEqual([expect.stringContaining(reason)]);
    },
    40_000
);

test.concurrent.each(["", "json"])(
    "the reason of a damaged database ignores that list as well, format %p",
    async (format) => {
        const { directory, databasePath } = createDataDirectory();
        fs.writeFileSync(databasePath, "not a database".repeat(1000));
        await using server = startServer(directory, {
            env: { IGLO_MONITOR_LOG_FORMAT: format },
            hideLog: "error_server",
        });

        expect(await server.exit()).toBe(1);
        expect(server.output.text).toContain("Failed to prepare your database: file is not a database");
    },
    40_000
);

test.concurrent("in the JSON format that line is JSON as well", async () => {
    const { directory } = createDataDirectory();
    await using server = startServer(directory, {
        args: ["--ssl-key=key.pem"],
        env: { IGLO_MONITOR_LOG_FORMAT: "json" },
    });

    expect(await server.exit()).toBe(1);
    const lines = server.output.text.trim().split("\n");
    expect(lines.filter((line) => line.includes('"level":"error"'))).toEqual([
        expect.stringContaining(`"msg":"The server did not start: ${reason}"`),
    ]);
}, 40_000);

test.concurrent("error.log gets the cause of a file that cannot be read", async () => {
    const { directory } = createDataDirectory();
    const missing = path.join(directory, "missing.pem");
    await using server = startServer(directory, { args: [`--ssl-key=${missing}`, `--ssl-cert=${missing}`] });

    expect(await server.exit()).toBe(1);
    expect(server.output.text).toContain("The server did not start: Cannot read the --ssl-key file: ENOENT");
    const errorLog = fs.readFileSync(path.join(directory, "error.log"), "utf8");
    expect(errorLog).toContain("_tag: 'ListenerTlsError'");
    expect(errorLog).toMatch(/cause: Error: ENOENT: no such file or directory[^]*syscall: 'open'/);
}, 40_000);

test.concurrent("the details are printed when the data directory is the problem", async () => {
    const { directory } = createDataDirectory();
    const file = path.join(directory, "a-file");
    fs.writeFileSync(file, "");
    await using server = startServer(directory, {
        dataDirectory: path.join(file, "data"),
    });

    expect(await server.exit()).toBe(1);
    // Without a module, as for every error that cannot be written.
    expect(server.output.text).toMatch(/\[\S*36m\S*\] \S*INFO:\S* Cannot write to error\.log/);
    expect(server.output.text).toContain("DataDirectoryError");
    expect(server.output.text).toMatch(/The server did not start: Cannot create the data directory: .*ENOTDIR/);
}, 40_000);
