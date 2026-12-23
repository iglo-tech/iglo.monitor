// Started by logger.test.ts, because the logger reads the environment while it loads.
import dayjs from "dayjs";
import timezone from "dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import { writeErrorLog } from "@/server/error-log";
import { debug, log } from "@/server/logger";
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
        log.exception("server", "the exception", "comes last");
        debug("without a module");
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
    timeLogger() {
        new TimeLogger().print("query");
    },
    errorLog() {
        writeErrorLog(directory, new Error("first", { cause: new Error("its cause") }), false);
        writeErrorLog(directory, { _tag: "Second", message: "not an Error" });
    },
};
for (const [name, start] of Object.entries(scenarios)) {
    if (name === scenario) {
        start();
    }
}
