import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkError } from "@/server/connection-error";
import { DataDirectory, dataPathsIn } from "@/server/services/data-directory";
import { ErrorLog, makeRecordError } from "@/server/services/error-log";
import { layerLoggingWith } from "@/server/services/logging";
import type { WriteLog } from "@/server/logger";

let directory: string;
let printed: Array<Array<unknown>>;

beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-error-log-"));
    printed = [];
});

afterEach(() => {
    setSystemTime();
    fs.rmSync(directory, { recursive: true, force: true });
});

const layerIn = (dataDir: string, write: WriteLog = (...line) => void printed.push(line)) =>
    ErrorLog.layer.pipe(
        Layer.provide(Layer.succeed(DataDirectory, { paths: dataPathsIn(dataDir), create: Effect.void })),
        Layer.provideMerge(layerLoggingWith(write))
    );

test("adds each error with its time in UTC", async () => {
    setSystemTime(new Date("2027-01-02T03:04:05.678+06:00"));
    await ErrorLog.use(({ append, record }) => Effect.andThen(append("first"), record({ code: 2 }))).pipe(
        Effect.provide(layerIn(directory)),
        Effect.runPromise
    );

    expect(fs.readFileSync(path.join(directory, "error.log"), "utf8")).toBe(
        "[2027-01-01 21:04:05] first\n[2027-01-01 21:04:05] { code: 2 }\n"
    );
    expect(printed).toEqual([]);
});

test("append fails when the file cannot be written, and record only mentions it", async () => {
    const layer = layerIn(path.join(directory, "missing"));
    const failure = await ErrorLog.use(({ append }) => append("lost")).pipe(
        Effect.flip,
        Effect.provide(layer),
        Effect.runPromise
    );
    expect(failure).toMatchObject({ _tag: "ErrorLogError", message: "Cannot write to error.log" });

    await ErrorLog.use(({ record }) => record("lost")).pipe(Effect.provide(layer), Effect.runPromise);
    expect(printed).toEqual([["", "info", "Cannot write to error.log"]]);
});

test("has no login of an address, and only our own words of a check error", async () => {
    const error = new Error("Cannot open redis://user:pass@cache.test/1", { cause: checkError`Answer: ${"private"}` });
    await ErrorLog.use(({ append }) => append(error)).pipe(Effect.provide(layerIn(directory)), Effect.runPromise);

    const content = fs.readFileSync(path.join(directory, "error.log"), "utf8");
    expect(content).toContain("Cannot open redis://cache.test/1");
    expect(content).toContain("Answer: [hidden]");
    expect(content).not.toMatch(/user:pass|private/);
});

test("keeps the fields of an error, but has only the type of a cause that is not an error", async () => {
    const coded = Object.assign(new Error("first"), { code: "E_CODE" });
    const errors = [coded, new Error("second", { cause: { password: "private" } })];
    await ErrorLog.use(({ append }) => Effect.forEach(errors, append)).pipe(
        Effect.provide(layerIn(directory)),
        Effect.runPromise
    );

    const content = fs.readFileSync(path.join(directory, "error.log"), "utf8");
    expect(content).toContain("code: 'E_CODE'");
    expect(content).toContain("Error: second\n");
    expect(content).toEndWith("\n[cause]: [object]\n");
    expect(content).not.toContain("private");
});

describe("the function for the handlers of unexpected errors", () => {
    test("writes at once, also after the runtime was disposed", async () => {
        const runtime = ManagedRuntime.make(layerIn(directory));
        const recordError = await runtime.runPromise(makeRecordError);
        const file = path.join(directory, "error.log");

        recordError("first");
        expect(fs.readFileSync(file, "utf8")).toEndWith("] first\n");
        await runtime.dispose();
        recordError("second");
        expect(fs.readFileSync(file, "utf8")).toEndWith("] second\n");
    });

    test("mentions a file that cannot be written, also after the runtime was disposed", async () => {
        const runtime = ManagedRuntime.make(layerIn(path.join(directory, "missing")));
        const recordError = await runtime.runPromise(makeRecordError);
        await runtime.dispose();

        recordError("lost");
        expect(printed).toEqual([["", "info", "Cannot write to error.log"]]);
    });

    // In its own process, because the test runner handles unexpected errors itself.
    test("does not cause the next unexpected error when the logger fails as well", async () => {
        const child = Bun.spawn(
            [
                process.execPath,
                path.join(import.meta.dirname, "unexpected-error-process.ts"),
                path.join(directory, "missing"),
            ],
            { stdout: "pipe", stderr: "inherit" }
        );

        expect(await new Response(child.stdout).text()).toBe(
            "handled Error: before the disposal\nlogger failed\nhandled Error: after the disposal\nlogger failed\n"
        );
        expect(await child.exited).toBe(0);
    });
});
