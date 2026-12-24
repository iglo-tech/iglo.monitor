import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { runApp } from "@/server/app-lifecycle";
import type { ServerPhases } from "@/server/app-lifecycle";
import { ErrorLog } from "@/server/services/error-log";

// Runs the lifecycle with a service whose disposal is slow or fails. Arguments: the phase in which it waits for
// a signal, or "failed" for a start that fails, and how the disposal ends. In "opening" and "working" the start and
// the work after it never end by themselves.
const [phase, disposal] = process.argv.slice(2);

const service = Layer.effectDiscard(
    Effect.acquireRelease(Effect.void, () =>
        Effect.gen(function* () {
            console.log("disposing");
            if (disposal === "slow") {
                yield* Effect.sleep(1500);
            }
            if (disposal === "failing") {
                return yield* Effect.die(new Error("disposal failed"));
            }
            console.log("disposed");
        })
    )
);

const errorLog = Layer.succeed(ErrorLog, { append: () => Effect.void, record: () => Effect.void });

const { promise: pending } = Promise.withResolvers<void>();
const phases = Promise.withResolvers<ServerPhases>();
const runtime = ManagedRuntime.make(Layer.merge(service, errorLog));
runApp(runtime, phases.promise);
await runtime.runPromise(Effect.void);

if (phase === "starting") {
    console.log("ready");
} else {
    phases.resolve({
        start: () => {
            if (phase === "opening") {
                console.log("ready");
                return pending;
            }
            return phase === "failed" ? Promise.reject(new Error("port in use")) : Promise.resolve();
        },
        afterStart: (stopSignal) => {
            stopSignal.addEventListener("abort", () => console.log("no more work"));
            console.log("working");
            console.log("ready");
            return phase === "working" ? pending : Promise.resolve();
        },
        stop: [
            async () => {
                console.log("stopping");
                await Bun.sleep(disposal === "slow" ? 500 : 0);
            },
        ],
        reportError: console.error,
    });
}
