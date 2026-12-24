import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { DataDirectory, dataPathsIn } from "@/server/services/data-directory";
import { ErrorLog, makeRecordError } from "@/server/services/error-log";
import { layerLoggingWith } from "@/server/services/logging";

// Handles unexpected errors as the server does, with a data directory that does not exist and a logger that fails.
const [directory] = process.argv.slice(2);

const failingLogger = layerLoggingWith(() => {
    console.log("logger failed");
    throw new Error("the output is closed");
});
const runtime = ManagedRuntime.make(
    ErrorLog.layer.pipe(
        Layer.provide(Layer.succeed(DataDirectory, { paths: dataPathsIn(directory), create: Effect.void })),
        Layer.provideMerge(failingLogger)
    )
);
const recordError = await runtime.runPromise(makeRecordError);

let handled = 0;
process.on("unhandledRejection", (error) => {
    handled += 1;
    console.log(`handled ${String(error)}`);
    if (handled > 5) {
        process.exit(1);
    }
    recordError(error);
});

void Promise.reject(new Error("before the disposal"));
await Bun.sleep(50);
await runtime.dispose();
void Promise.reject(new Error("after the disposal"));
await Bun.sleep(50);
