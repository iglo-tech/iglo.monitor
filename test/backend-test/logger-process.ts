// Started by logger.test.ts, because the logger reads the environment while it loads.
import dayjs from "dayjs";
import timezone from "dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { log } from "@/server/logger";
import { DataDirectory, dataPathsIn } from "@/server/services/data-directory";
import { ErrorLog } from "@/server/services/error-log";
import { printServerUrls } from "@/server/server-urls";
import { layerLogging } from "@/server/services/logging";
import { TimeLogger } from "@/server/time-logger";

dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.tz.setDefault("Asia/Tokyo");

const [scenario, directory = ""] = process.argv.slice(2);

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
