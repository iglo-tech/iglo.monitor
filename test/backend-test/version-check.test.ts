import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { defaultAppConfig } from "@/../test/app-config";
import { VersionChecker } from "@/server/check-version";
import httpClient from "@/server/http-client";
import { AppConfig } from "@/server/services/app-config";
import { layerLoggingWith } from "@/server/services/logging";
import { SettingsError, SettingsStore } from "@/server/services/settings-store";

const RELEASES = "https://api.github.com/repos/iglo-tech/iglo.monitor/releases/latest";

let stored: boolean | null;
let release: (interruption?: AbortSignal) => Promise<{ data: { tag_name?: string | number } | null }>;
let readSetting: Effect.Effect<boolean | null, SettingsError>;
let logged: Array<string>;
let get: ReturnType<typeof spyOn<typeof httpClient, "get">>;

const latest = VersionChecker.use(({ latestVersion }) => latestVersion);
const start = VersionChecker.use((checker) => checker.start);

/** Lets the time pass, and a check that is due end. */
const pass = (hours: number) =>
    Effect.andThen(
        TestClock.adjust(`${hours} hours`),
        Effect.promise(() => Bun.sleep(1))
    );

function run<A, E>(body: Effect.Effect<A, E, VersionChecker>, pretendUpdateExists = false) {
    const services = Layer.mergeAll(
        Layer.succeed(AppConfig, { ...defaultAppConfig, pretendUpdateExists }),
        Layer.mock(SettingsStore, { read: () => readSetting })
    );
    const logging = layerLoggingWith((module, level, ...parts) => {
        if (level !== "debug") {
            logged.push([level, module, ...parts].join(" "));
        }
    });
    return Effect.runPromise(
        body.pipe(
            Effect.provide(
                VersionChecker.layer.pipe(
                    Layer.provide(services),
                    Layer.provideMerge(Layer.merge(logging, TestClock.layer()))
                )
            )
        )
    );
}

beforeEach(() => {
    stored = null;
    logged = [];
    readSetting = Effect.sync(() => stored);
    release = async () => ({ data: { tag_name: "v9.8.7" } });
    get = spyOn(httpClient, "get").mockImplementation(async (_url, options) => ({
        ...(await release(options?.interruption)),
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        url: RELEASES,
        request: null,
    }));
});

afterEach(() => get.mockRestore());

test("the newest version is unknown until the first check, which begins with the start", () =>
    run(
        Effect.gen(function* () {
            yield* start;
            expect(yield* latest).toBeNull();
            yield* pass(0);
            expect(yield* latest).toBe("9.8.7");
            expect(get.mock.calls.map(([url]) => url)).toEqual([RELEASES]);
        })
    ));

test("it is checked again every 48 hours, and no more once the services end", async () => {
    await run(
        Effect.gen(function* () {
            yield* start;
            yield* pass(0);
            release = async () => ({ data: { tag_name: "10.0.0" } });
            yield* pass(47);
            expect(yield* latest).toBe("9.8.7");
            yield* pass(1);
            expect(yield* latest).toBe("10.0.0");
            yield* pass(48);
            expect(get).toHaveBeenCalledTimes(3);
        })
    );
    await Bun.sleep(5);
    expect(get).toHaveBeenCalledTimes(3);
});

test("the 48 hours count from the start of a check, also when it is slow or never ends", () =>
    run(
        Effect.gen(function* () {
            const slow = Promise.withResolvers<{ data: { tag_name: string } }>();
            release = () => slow.promise;
            yield* start;
            yield* pass(1);
            slow.resolve({ data: { tag_name: "v9.8.7" } });
            yield* pass(0);
            expect(yield* latest).toBe("9.8.7");
            release = () => Promise.withResolvers<never>().promise;
            yield* pass(46);
            expect(get).toHaveBeenCalledTimes(1);
            yield* pass(1);
            expect(get).toHaveBeenCalledTimes(2);
            yield* pass(48);
            expect(get).toHaveBeenCalledTimes(3);
        })
    ));

test("the end of the services interrupts a request that still runs", async () => {
    let signal: AbortSignal | undefined;
    release = (interruption) => {
        signal = interruption;
        return Promise.withResolvers<never>().promise;
    };
    await run(Effect.andThen(start, pass(0)));
    expect(signal?.aborted).toBe(true);
    expect(logged).toEqual([]);
});

test("the setting is read before every check, and only false turns it off", () =>
    run(
        Effect.gen(function* () {
            stored = false;
            yield* start;
            yield* pass(0);
            expect(get).not.toHaveBeenCalled();
            stored = true;
            yield* pass(48);
            expect(yield* latest).toBe("9.8.7");
            stored = false;
            yield* pass(48);
            expect(get).toHaveBeenCalledTimes(1);
            expect(yield* latest).toBe("9.8.7");
        })
    ));

test.each([
    ["no tag", async () => ({ data: {} })],
    ["a tag that is no text", async () => ({ data: { tag_name: 5 } })],
    ["no data", async () => ({ data: null })],
])("an answer with %s changes nothing", (_case, answer) =>
    run(
        Effect.gen(function* () {
            yield* start;
            yield* pass(0);
            release = answer;
            yield* pass(48);
            expect(yield* latest).toBe("9.8.7");
            expect(logged).toEqual([]);
        })
    )
);

test("a failed check is logged without its error, keeps the version, and the next one comes", () =>
    run(
        Effect.gen(function* () {
            yield* start;
            yield* pass(0);
            release = () => Promise.reject(new Error("private detail"));
            yield* pass(48);
            readSetting = Effect.fail(new SettingsError({ message: "private detail", cause: null }));
            yield* pass(48);
            expect(yield* latest).toBe("9.8.7");
            const line = "info update-checker Failed to check for new versions";
            expect(logged).toEqual([line, line]);
            readSetting = Effect.succeed(null);
            release = async () => ({ data: { tag_name: "v9.9.0" } });
            yield* pass(48);
            expect(yield* latest).toBe("9.9.0");
        })
    ));

test("a test of the page can pretend that there is an update", () =>
    run(
        Effect.gen(function* () {
            yield* start;
            yield* pass(0);
            expect(yield* latest).toBe("1000.0.0");
        }),
        true
    ));
