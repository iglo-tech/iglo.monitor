import fs from "node:fs";
import path from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { defaultDataDir, isCompiledBinary } from "@/server/app-paths";
import { runCommandSync } from "@/server/process-helper";
import { isDev } from "@/server/runtime-flags";
import { AppConfig } from "@/server/services/app-config";
import { errorMessage } from "@/server/services/error-message";

export class DataDirectoryError extends Schema.TaggedError<DataDirectoryError>()("DataDirectoryError", {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
}) {}

export interface DataPaths {
    readonly dataDir: string;
    readonly sqlitePath: string;
    readonly screenshotDir: string;
    readonly dockerTlsDir: string;
}

export const dataPathsIn = (dataDir: string): DataPaths => ({
    dataDir,
    sqlitePath: path.join(dataDir, "kuma.db"),
    screenshotDir: path.join(dataDir, "screenshots/"),
    dockerTlsDir: path.join(dataDir, "docker-tls/"),
});

// Without git there is no branch to separate.
const currentGitBranch = Effect.try({
    try: () => String(runCommandSync("git", ["rev-parse", "--abbrev-ref", "HEAD"]).stdout).trim(),
    catch: errorMessage,
}).pipe(Effect.orElseSucceed(() => ""));

/** In development each branch gets its own directory, so that one branch does not migrate the database of another. */
const branchDataDir = Effect.gen(function* () {
    if (!isDev) {
        return undefined;
    }
    const branch = yield* currentGitBranch;
    // HEAD is a detached head.
    if (["", "main", "HEAD"].includes(branch)) {
        yield* Effect.logDebug("No branch-specific development data directory selected");
        return undefined;
    }
    yield* Effect.logInfo(`Using development data directory for branch ${branch}`);
    return path.join("./data/dev-data/", branch, "/");
});

/** Where the database, screenshots, Docker certificates and `error.log` are. */
export class DataDirectory extends Context.Service<
    DataDirectory,
    { readonly paths: DataPaths; readonly create: Effect.Effect<void, DataDirectoryError> }
>()("iglo.monitor/services/DataDirectory") {
    /**
     * Building it only decides on the paths, and fails when `--data-dir` has no value. The server creates the
     * directory when it starts.
     */
    static readonly layer = Layer.effect(
        DataDirectory,
        Effect.gen(function* () {
            const { dataDir: chosen } = yield* AppConfig;
            if (typeof chosen === "boolean") {
                return yield* new DataDirectoryError({ message: "--data-dir needs a value." });
            }
            const fallback = isCompiledBinary() ? defaultDataDir() : "./data/";
            const dataDir = chosen === undefined ? ((yield* branchDataDir) ?? fallback) : chosen;
            const paths = dataPathsIn(dataDir);

            const create = Effect.gen(function* () {
                yield* Effect.try({
                    try: () => {
                        for (const directory of [paths.dataDir, paths.screenshotDir, paths.dockerTlsDir]) {
                            if (!fs.existsSync(directory)) {
                                fs.mkdirSync(directory, { recursive: true });
                            }
                        }
                    },
                    catch: (cause) =>
                        new DataDirectoryError({
                            message: `Cannot create the data directory: ${errorMessage(cause)}`,
                            cause,
                        }),
                });
                yield* Effect.logInfo(`Data Dir: ${dataDir}`);
            });

            return { paths, create };
        })
    );
}
