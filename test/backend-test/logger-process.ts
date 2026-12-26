// Started by logger.test.ts, because the logger reads the environment while it loads.
import { Database } from "bun:sqlite";
import dayjs from "dayjs";
import timezone from "@/modules/dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { CheckError, checkError } from "@/server/connection-error";
import { log, writeAlways } from "@/server/logger";
import { DataDirectory, dataPathsIn } from "@/server/services/data-directory";
import { ErrorLog } from "@/server/services/error-log";
import { sendProxyList } from "@/server/client";
import { ProxyRepository } from "@/server/repositories/proxies";
import { logServerUrls } from "@/server/server-urls";
import { layerLogging } from "@/server/services/logging";

dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.tz.setDefault("Asia/Tokyo");

const [scenario, directory = ""] = process.argv.slice(2);

// The text format prints the lines of the source around an error, so a value must not stand in them.
const fixture = (name: string) => ["fixture", name].join("-");

const cyclic: Array<unknown> = [];
cyclic.push(cyclic, "cyclic");

const construct: (target: DateConstructor, args: Array<unknown>) => Date = Reflect.construct;
const RealDate = Date;

function setClock(time: string) {
    const now = RealDate.parse(time);
    RealDate.now = () => now;
    globalThis.Date = new Proxy(RealDate, {
        construct: (target, args) => construct(target, args.length === 0 ? [now] : args),
    });
}

const fail = () => {
    throw new Error("must not be called");
};

const scenarios = {
    levels() {
        log.info("server", "one", { two: 2 });
        log.warn("server", "careful");
        log.error("server", "broken");
        log.debug("server", "details");
    },
    times() {
        setClock("2027-01-19T03:00:00Z");
        log.info("server", "one");
        setClock("2027-01-19T15:59:59Z");
        log.warn("server", "two");
        setClock("2027-07-01T00:00:00Z");
        log.error("server", "three");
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
    fields() {
        const url = `postgres://user:${fixture("login")}@db.test/app`;
        log.info(
            "server",
            "See https://page.test/list",
            { url, page: "https://page.test/a?b=1", mail: "me@mail.test" },
            "or ask@mail.test"
        );
    },
    forgedPlaces() {
        log.error("server", checkError`Unexpected answer: ${`one\n    at ${fixture("place")} (x.ts:1:1)\ntwo`}`);
    },
    otherCauses() {
        log.error("server", new Error("an object", { cause: { password: fixture("password") } }));
        log.error("server", new AggregateError([fixture("text")], "a text"));
    },
    errorsInValues() {
        const error = new Error("outer", { cause: checkError`Answer: ${fixture("answer")}` });
        const list: Array<unknown> = [checkError`Answer: ${fixture("answer")}`];
        list.push(list);
        log.error("server", { error, password: { error: new Error("inner", { cause: { a: fixture("field") } }) } });
        log.error("server", list);
        log.error("server", [checkError`Answer: ${fixture("answer")}`, 5n]);
        log.error("server", "the end");
    },
    hostileValues() {
        const endless = (): Error => Object.defineProperty(new Error("endless"), "cause", { get: endless });
        const chain = Array.from({ length: 1000 }).reduce<Error>(
            (cause, _, n) => new Error(`c${n}`, { cause }),
            endless()
        );
        const values = [
            Object.defineProperty(new Error("getter"), "cause", { get: fail }),
            endless(),
            chain,
            { toJSON: fail, toString: fail, [Symbol.toPrimitive]: fail },
            Object.defineProperty(new Error("no message"), "message", { get: fail }),
            Object.defineProperty(checkError`Answer: ${fixture("answer")}`, "stack", { get: fail }),
            Object.defineProperty(new AggregateError([], "no list"), "errors", { value: null }),
            new Proxy({}, { get: fail, getPrototypeOf: fail, ownKeys: fail }),
        ];
        for (const [index, value] of values.entries()) {
            log.error("server", `value ${index}`, value);
        }
        log.error("server", "the end");
    },
    unexpected() {
        writeAlways("server", "error", new Error("nobody expected this"));
    },
    listening: () =>
        logServerUrls({ port: 3001, hostname: "127.0.0.1", isHTTPS: false }).pipe(
            Effect.provide(layerLogging),
            Effect.runPromise
        ),
    timings: () =>
        sendProxyList({ to: () => ({ emit: () => true }) }, 1).pipe(
            Effect.provide(Layer.merge(layerLogging, Layer.mock(ProxyRepository, { list: () => Effect.succeed([]) }))),
            Effect.runPromise
        ),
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
