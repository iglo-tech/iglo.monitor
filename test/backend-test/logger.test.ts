import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const directories: Array<string> = [];

afterEach(() => {
    for (const directory of directories.splice(0)) {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

function createDirectory() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-logger-"));
    directories.push(directory);
    return directory;
}

const unset = {
    IGLO_MONITOR_HIDE_LOG: undefined,
    IGLO_MONITOR_LOG_FORMAT: undefined,
    TIMELOGGER: undefined,
    FORCE_COLOR: undefined,
    NO_COLOR: undefined,
};

async function run(scenario: string, env: Record<string, string> = {}, directory = "") {
    const child = Bun.spawn(
        [process.execPath, path.join(import.meta.dirname, "logger-process.ts"), scenario, directory],
        {
            env: { ...process.env, ...unset, NODE_ENV: "production", ...env },
            stdout: "pipe",
            stderr: "pipe",
        }
    );
    const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    return { stdout, stderr, exitCode };
}

// Asia/Tokyo is the timezone that the process sets, as the server does with its own setting.
const hideTime = (text: string) => text.replaceAll(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+09:00/g, "<time>");
const messages = (text: string) =>
    Array.from(text.matchAll(/(?:INFO|WARN|ERROR|DEBUG):\S* (.*)/g), ([, message]) => message);

const visible = async (hideLog: string) => {
    const { stdout, stderr } = await run("modules", { NODE_ENV: "development", IGLO_MONITOR_HIDE_LOG: hideLog });
    return messages(stdout + stderr).filter((message) => /^(info|warn|debug) /.test(message));
};

// Scripts wait for this line, see #302.
test("the line with the address keeps its text in both formats", async () => {
    const text = await run("listening");
    const json = await run("listening", { IGLO_MONITOR_LOG_FORMAT: "json" });

    expect(messages(text.stdout)).toEqual(["Listening on:  http://127.0.0.1:3001"]);
    expect(JSON.parse(json.stdout).msg).toBe("Listening on:  http://127.0.0.1:3001");
});

describe("text format", () => {
    test("colours the time, module and level, and sends warnings and errors to stderr", async () => {
        const { stdout, stderr } = await run("levels");

        expect(hideTime(stdout)).toBe(
            "\u001B[36m<time>\u001B[0m [\u001B[32mSERVER\u001B[0m] \u001B[36mINFO:\u001B[0m one {\n  two: 2,\n}\n"
        );
        expect(hideTime(stderr)).toBe(
            [
                "\u001B[36m<time>\u001B[0m [\u001B[32mSERVER\u001B[0m] \u001B[33mWARN:\u001B[0m careful",
                "\u001B[36m<time>\u001B[0m [\u001B[32mSERVER\u001B[0m] \u001B[31mERROR:\u001B[0m broken",
                "",
            ].join("\n")
        );
    });

    test("prints debug lines in development only", async () => {
        const { stdout } = await run("levels", { NODE_ENV: "development" });

        expect(messages(stdout)).toEqual(["one {", "details"]);
        expect(hideTime(stdout)).toContain(
            "\u001B[90m<time>\u001B[0m [\u001B[32mSERVER\u001B[0m] \u001B[90mDEBUG:\u001B[0m details"
        );
    });

    test("prints an error with its stack", async () => {
        const { stderr } = await run("values");

        expect(stderr).toContain("error: the reason");
        expect(stderr).toContain("logger-process.ts:");
    });
});

describe("JSON format", () => {
    test("prints one object per line, all to stdout", async () => {
        const { stdout, stderr } = await run("levels", { IGLO_MONITOR_LOG_FORMAT: "json" });

        expect(stderr).toBe("");
        expect(hideTime(stdout).trim().split("\n")).toEqual([
            String.raw`{"time":"<time>","module":"SERVER","level":"info","msg":"one {\"two\":2}"}`,
            '{"time":"<time>","module":"SERVER","level":"warn","msg":"careful"}',
            '{"time":"<time>","module":"SERVER","level":"error","msg":"broken"}',
        ]);
    });

    test("prints values as JSON, or as text when that is not possible", async () => {
        const { stdout } = await run("values", { IGLO_MONITOR_LOG_FORMAT: "json" });
        const [values, error] = hideTime(stdout).trim().split("\n");

        expect(values).toBe('{"time":"<time>","module":"SERVER","level":"info","msg":"text 1 null  [1] 5 ,cyclic"}');
        // Bug #306
        expect(error).toBe('{"time":"<time>","module":"SERVER","level":"error","msg":"{}"}');
    });

    test("another value selects the text format", async () => {
        const { stdout } = await run("levels", { IGLO_MONITOR_LOG_FORMAT: "JSON" });

        expect(stdout).toContain("INFO:");
    });
});

describe("IGLO_MONITOR_HIDE_LOG", () => {
    test("hides one level of one module, in any letter case", async () => {
        expect(await visible("INFO_db,debug_monitor,info_Domain_Expiry")).toEqual(["info server", "warn db"]);
    });

    test("ignores an entry without a level", async () => {
        expect(await visible("db,info_server")).toEqual([
            "info db",
            "info DB",
            "info domain_expiry",
            "debug Monitor",
            "warn db",
        ]);
    });

    test.each(["db", "info_db", ","])("prints the list at the start in development for %p", async (hideLog) => {
        const env = { IGLO_MONITOR_HIDE_LOG: hideLog };
        const development = await run("none", { ...env, NODE_ENV: "development" });

        expect(messages(development.stdout)).toEqual(["IGLO_MONITOR_HIDE_LOG is set", "{"]);
        expect((await run("none", env)).stdout).toBe("");
    });

    test("prints nothing at the start when it is empty", async () => {
        const { stdout } = await run("none", { IGLO_MONITOR_HIDE_LOG: "", NODE_ENV: "development" });

        expect(stdout).toBe("");
    });

    // Bug #305
    test.each(["trace_server", "info_db, info_server"])("stops the process for %p", async (hideLog) => {
        const { exitCode, stderr } = await run("modules", { IGLO_MONITOR_HIDE_LOG: hideLog });

        expect(exitCode).toBe(1);
        expect(stderr).toContain("TypeError");
    });
});

describe("TimeLogger", () => {
    test("prints the elapsed time in development when TIMELOGGER is 1", async () => {
        const { stdout } = await run("timeLogger", { NODE_ENV: "development", TIMELOGGER: "1" });

        expect(stdout).toMatch(/^query: \d+ms\n$/);
    });

    test.each([
        { NODE_ENV: "production", TIMELOGGER: "1" },
        { NODE_ENV: "development", TIMELOGGER: "true" },
    ])("prints nothing with %p", async (env) => {
        expect((await run("timeLogger", env)).stdout).toBe("");
    });
});

describe("error.log", () => {
    test("gets each error with its UTC time, stack and cause, after what it already has", async () => {
        const directory = createDirectory();
        const file = path.join(directory, "error.log");
        fs.writeFileSync(file, "earlier\n");

        const { stdout, stderr } = await run("errorLog", {}, directory);
        const content = fs.readFileSync(file, "utf8");

        expect(content).toMatch(
            /^earlier\n\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\] Error: first\n {4}at .*logger-process\.ts/
        );
        expect(content).toContain("[cause]: Error: its cause\n");
        expect(content).toMatch(/\n\[[\d :-]{19}\] \{ _tag: 'Second', message: 'not an Error' \}\n$/);
        expect(stdout + stderr).toBe("");
    });

    test("reports a directory that does not exist and goes on", async () => {
        const { exitCode, stdout } = await run("errorLog", {}, path.join(createDirectory(), "missing"));

        expect(exitCode).toBe(0);
        expect(messages(stdout)).toEqual(["Cannot write to error.log", "Cannot write to error.log"]);
    });
});
