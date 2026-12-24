// Started by logger.test.ts, because the logger reads the environment while it loads.
import { Database } from "bun:sqlite";
import dayjs from "dayjs";
import timezone from "dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { CheckError, checkError } from "@/server/connection-error";
import { log, writeAlways } from "@/server/logger";
import { DataDirectory, dataPathsIn } from "@/server/services/data-directory";
import { ErrorLog } from "@/server/services/error-log";
import { printServerUrls } from "@/server/server-urls";
import { layerLogging } from "@/server/services/logging";
import { TimeLogger } from "@/server/time-logger";

dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.tz.setDefault("Asia/Tokyo");

const [scenario, directory = ""] = process.argv.slice(2);

// The text format prints the lines of the source around an error, so a value must not stand in them.
const fixture = (name: string) => ["fixture", name].join("-");

const cyclic: Array<unknown> = [];
cyclic.push(cyclic, "cyclic");

const scenarios = {
    levels() {
        log.info("server", "one", { two: 2 });
        log.warn("server", "careful");
        log.error("server", "broken");
        log.debug("server", "details");
    },
    modules() {
        log.info("db", "info db");
        log.warn("db", "warn db");
        log.info("DB", "info DB");
        log.info("domain_expiry", "info domain_expiry");
        log.debug("Monitor", "debug Monitor");
        log.info("server", "info server");
    },
    values() {
        log.info("server", "text", 1, null, undefined, [1], 5n, cyclic);
        log.error("server", new Error("the reason"));
    },
    errors() {
        const database = new Database(":memory:");
        try {
            database.run("SELECT * FROM missing");
        } catch (error) {
            log.error("db", error);
        }
        log.error("server", "Cannot save:", new Error("outer", { cause: new Error("middle", { cause: "inner" }) }));
        log.error("server", new AggregateError([new Error("one"), new Error("two")], "both"));
        log.error("server", { error: new Error("in an object") });
        const circular = new Error("circular");
        circular.cause = circular;
        log.error("server", circular);
        log.error("server", Object.assign(new Error("with fields"), { code: "E_CODE", input: "a field" }));
    },
    privateValues() {
        const address = `postgres://user:${fixture("login")}@db.test/app`;
        const answer = checkError`Unexpected answer: ${fixture("answer")}, try again`;
        log.error("server", `Cannot open ${address}`, { address });
        log.error("server", new Error(`Cannot open ${address}`, { cause: answer }));
        log.error("server", Object.assign(new Error("invalid"), { input: address }));
        log.error("server", answer, new CheckError("Our own words"));
        log.info("server", `See https://page.test/@name/list?token=${fixture("query")}#${fixture("part")} for more`);
    },
    unexpected() {
        writeAlways("server", "error", new Error("nobody expected this"));
    },
    listening() {
        printServerUrls("server", 3001, "127.0.0.1");
    },
    timeLogger() {
        new TimeLogger().print("query");
    },
    errorLog: () =>
        Effect.gen(function* () {
            const { record } = yield* ErrorLog;
            yield* record(new Error("first", { cause: new Error("its cause") }));
            yield* record({ _tag: "Second", message: "not an Error" });
        }).pipe(
            Effect.provide(
                ErrorLog.layer.pipe(
                    Layer.provide(Layer.succeed(DataDirectory, { paths: dataPathsIn(directory), create: Effect.void })),
                    Layer.provideMerge(layerLogging)
                )
            ),
            Effect.runPromise
        ),
};
for (const [name, start] of Object.entries(scenarios)) {
    if (name === scenario) {
        await start();
    }
}
