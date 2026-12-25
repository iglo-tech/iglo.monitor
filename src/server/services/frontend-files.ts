import fs from "node:fs";
import path from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { isCompiledBinary } from "@/server/app-paths";
import { embeddedAssets } from "@/server/embedded-assets";
import { isDev } from "@/server/runtime-flags";

export class FrontendFilesError extends Schema.TaggedError<FrontendFilesError>()("FrontendFilesError", {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
}) {}

/** The files that the build also embeds: `.vite/` is only for the build. */
function builtFiles(directory: string) {
    const names = [...new Bun.Glob("**/*").scanSync({ cwd: directory, dot: true })].filter(
        (name) => !name.startsWith(".vite/")
    );
    return new Map(names.map((name) => [name, path.join(directory, name)]));
}

const notBuilt = (cause?: unknown) =>
    new FrontendFilesError({ message: "Cannot find frontend assets. Build the binary with `bun run build`.", cause });

const read = Effect.fnUntraced(function* (list: () => ReadonlyMap<string, string>) {
    const paths = yield* Effect.try({ try: list, catch: notBuilt });
    const index = paths.get("index.html");
    if (index === undefined) {
        return yield* notBuilt();
    }
    return { page: yield* Effect.try({ try: () => fs.readFileSync(index, "utf8"), catch: notBuilt }), paths };
});

/** The built frontend. The files are listed once, so a name from a request never becomes a path. */
export class FrontendFiles extends Context.Service<
    FrontendFiles,
    {
        /** The document of every page. Empty if the frontend is not built, which only development allows. */
        readonly page: string;
        /** The path of a file by its name, such as `icon.svg`. */
        readonly paths: ReadonlyMap<string, string>;
    }
>()("iglo.monitor/services/FrontendFiles") {
    /** Development may start without a built frontend, because Vite serves it then. */
    static readonly layerFrom = (list: () => ReadonlyMap<string, string>, isOptional: boolean) => {
        const files = read(list);
        return Layer.effect(
            FrontendFiles,
            isOptional ? Effect.orElseSucceed(files, () => ({ page: "", paths: new Map<string, string>() })) : files
        );
    };
    static readonly layerFromDirectory = (directory: string, isOptional: boolean) =>
        FrontendFiles.layerFrom(() => builtFiles(directory), isOptional);
    static readonly layer = isCompiledBinary()
        ? FrontendFiles.layerFrom(embeddedAssets, false)
        : FrontendFiles.layerFromDirectory(path.resolve("dist"), isDev);
}
