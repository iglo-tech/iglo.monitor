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

test.each(["", "json"])(
    "no line has a login of an address or what a check error inserts, format %p",
    async (format) => {
        const { stdout, stderr } = await run("privateValues", { IGLO_MONITOR_LOG_FORMAT: format });
        const text = stdout + stderr;

        expect(text).not.toContain("fixture-");
        expect(text).toContain("Cannot open postgres://db.test/app");
        expect(text).toContain("Unexpected answer: [hidden], try again");
        expect(text).toContain("Our own words");
        expect(text).toContain("See https://[hidden]@name/list for more");
    }
);

describe.each(["", "json"])("format %p", (format) => {
    const print = async (scenario: string) => {
        const { exitCode, stdout, stderr } = await run(scenario, { IGLO_MONITOR_LOG_FORMAT: format });
        expect(exitCode).toBe(0);
        return stdout + stderr;
    };

    test("each line has the time at which it was written", async () => {
        const text = await print("times");

        expect(text.match(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)/g)).toEqual([
            "2027-01-19T12:00:00+09:00",
            "2027-01-20T00:59:59+09:00",
            "2027-07-01T09:00:00+09:00",
        ]);
    });

    test("an inserted text cannot add a place to the stack of a check error", async () => {
        const text = await print("forgedPlaces");

        expect(text).toContain("Unexpected answer: [hidden]");
        expect(text).toContain("logger-process.ts:");
        expect(text).not.toContain("fixture-");
    });

    test("of a cause that is not an error only the type is printed", async () => {
        const text = await print("otherCauses");

        expect(text).toContain("[cause]: [object]");
        expect(text).toContain("[cause]: [string]");
        expect(text).not.toContain("fixture-");
    });

    test("an error inside another value shows no more than elsewhere", async () => {
        const text = await print("errorsInValues");

        expect(text).toContain("outer");
        expect(text).toContain("Answer: [hidden]");
        expect(text).toContain("the end");
        expect(text).not.toContain("fixture-");
    });

    test("a value that cannot be printed does not stop the logger", async () => {
        const text = await print("hostileValues");

        expect(text.match(/value \d/g)?.join()).toBe("value 0,value 1,value 2,value 3,value 4,value 5,value 6,value 7");
        expect(text).not.toContain("fixture-");
        expect(text).toContain("the end");
        expect(text).toContain("c990");
        expect(text).not.toContain("c980");
    });
});

test.each(["", "json"])("the list cannot hide an unexpected error, format %p", async (format) => {
    const env = { IGLO_MONITOR_LOG_FORMAT: format, IGLO_MONITOR_HIDE_LOG: "error_server" };
    const { stdout, stderr } = await run("unexpected", env);

    expect(stdout + stderr).toMatch(/SERVER[^]*nobody expected this/);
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

    test("cleans each value on its own, so a line keeps all its fields", async () => {
        const { stdout } = await run("fields", { IGLO_MONITOR_LOG_FORMAT: "json" });
        const line = JSON.parse(stdout);
        const [, fields = ""] = /^See https:\/\/page\.test\/list (\{.*\}) or ask@mail\.test$/.exec(line.msg) ?? [];

        expect(line).toMatchObject({ module: "SERVER", level: "info" });
        expect(JSON.parse(fields)).toEqual({
            url: "postgres://db.test/app",
            page: "https://page.test/a",
            mail: "me@mail.test",
        });
    });

    test("prints values as JSON, or as text when that is not possible", async () => {
        const { stdout } = await run("values", { IGLO_MONITOR_LOG_FORMAT: "json" });
        const [values] = hideTime(stdout).trim().split("\n");

        expect(values).toBe(
            '{"time":"<time>","module":"SERVER","level":"info","msg":"text 1 null  [1] 5 [a value that cannot be printed]"}'
        );
    });

    test("prints an error with its stack and causes, and without its other fields", async () => {
        const { stdout, stderr } = await run("errors", { IGLO_MONITOR_LOG_FORMAT: "json" });
        const [sqlite, nested, aggregate, inObject, circular, withFields, ...rest] = stdout
            .trim()
            .split("\n")
            .map((line) => String(JSON.parse(line).msg));

        expect(stderr).toBe("");
        expect(rest).toEqual([]);
        expect(sqlite).toContain("no such table: missing");
        expect(nested).toMatch(
            /^Cannot save: Error: outer\n {4}at [^]*\n\[cause\]: Error: middle\n {4}at [^]*\n\[cause\]: \[string\]$/
        );
        expect(aggregate).toMatch(/^AggregateError: both\n[^]*\[cause\]: Error: one\n[^]*\[cause\]: Error: two\n/);
        expect(inObject).toContain(String.raw`{"error":"Error: in an object\n`);
        expect(circular.match(/circular/g)).toHaveLength(1);
        expect(withFields).toMatch(/^Error: with fields\n/);
        expect(withFields).not.toMatch(/E_CODE|a field/);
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

    test("allows spaces around an entry", async () => {
        expect(await visible(" info_db , info_server,info_domain_expiry ")).toEqual(["debug Monitor", "warn db"]);
    });

    test.each(["", "json"])("names what it ignores in one warning and hides the rest, format %p", async (format) => {
        const { exitCode, stdout, stderr } = await run("modules", {
            IGLO_MONITOR_LOG_FORMAT: format,
            IGLO_MONITOR_HIDE_LOG: "db,Trace_server,,info_db,constructor_db,__proto__,info_,warn_db,warn_server",
        });
        const text = stdout + stderr;

        expect(exitCode).toBe(0);
        expect(text.match(/IGLO_MONITOR_HIDE_LOG.*/g)).toEqual([
            expect.stringContaining(
                "IGLO_MONITOR_HIDE_LOG: ignored db, Trace_server, constructor_db, __proto__, info_. "
            ),
        ]);
        expect(text).toContain("info server");
        expect(text).not.toMatch(/info db|info DB|warn db/);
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
});

describe("the time that a list takes", () => {
    test("is logged in development when TIMELOGGER is 1", async () => {
        const { stdout } = await run("timings", { NODE_ENV: "development", TIMELOGGER: "1" });

        expect(messages(stdout)).toEqual([expect.stringMatching(/^Sent proxyList: \d+ms$/)]);
    });

    test.each([
        { NODE_ENV: "production", TIMELOGGER: "1" },
        { NODE_ENV: "development", TIMELOGGER: "true" },
    ])("logs nothing with %p", async (env) => {
        expect((await run("timings", env)).stdout).toBe("");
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
