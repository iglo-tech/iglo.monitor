import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import { FrontendFiles } from "@/server/services/frontend-files";

const read = (directory: string, isOptional = false) =>
    Effect.runPromise(
        FrontendFiles.useSync(({ page, paths }) => ({ page, paths: Object.fromEntries(paths) })).pipe(
            Effect.provide(FrontendFiles.layerFromDirectory(directory, isOptional))
        )
    );

function withDirectory(files: ReadonlyArray<string>) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "frontend-files-"));
    for (const file of files) {
        fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
        fs.writeFileSync(path.join(directory, file), `content of ${file}`);
    }
    return { directory, [Symbol.dispose]: () => fs.rmSync(directory, { recursive: true }) };
}

test("lists the files that the build embeds, by their names in a URL", async () => {
    using built = withDirectory(["index.html", "assets/app.js", "assets/app.js.br", ".vite/manifest.json"]);
    const names = ["index.html", "assets/app.js", "assets/app.js.br"];
    expect(await read(built.directory)).toEqual({
        page: "content of index.html",
        paths: Object.fromEntries(names.map((name) => [name, path.join(built.directory, name)])),
    });
});

test("without a built frontend, only development starts", async () => {
    using unfinished = withDirectory(["icon.svg"]);
    for (const directory of [unfinished.directory, path.join(unfinished.directory, "missing")]) {
        const failure: unknown = await read(directory).catch((error: unknown) => error);
        expect(failure).toMatchObject({
            _tag: "FrontendFilesError",
            message: "Cannot find frontend assets. Build the binary with `bun run build`.",
        });
        expect(await read(directory, true)).toEqual({ page: "", paths: {} });
    }
});
