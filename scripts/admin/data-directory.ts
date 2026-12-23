import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import type { Arguments } from "@/server/args";
import { AppConfig } from "@/server/services/app-config";
import { DataDirectory } from "@/server/services/data-directory";
import { layerLogging } from "@/server/services/logging";

/** Creates the data directory that the server would use with these arguments, and returns its paths. */
export async function openDataDirectory(args: Arguments) {
    const runtime = ManagedRuntime.make(
        DataDirectory.layer.pipe(Layer.provide(AppConfig.layerFromArgs(args)), Layer.provideMerge(layerLogging))
    );
    try {
        return await runtime.runPromise(DataDirectory.use(({ create, paths }) => Effect.as(create, paths)));
    } finally {
        await runtime.dispose();
    }
}
