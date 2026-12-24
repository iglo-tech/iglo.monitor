import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultAppConfig } from "@/../test/app-config";
import { isNode, nodeEnv, setEnvironmentDefaults } from "@/server/runtime-flags";
import { AppConfig } from "@/server/services/app-config";
import { DataDirectory, dataPathsIn } from "@/server/services/data-directory";

// In development the branch of the checkout would choose the directory.
void mock.module("@/server/runtime-flags", () => ({
    isDev: false,
    isNode,
    nodeEnv,
    setEnvironmentDefaults,
}));

let directory: string;

beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-data-directory-"));
});

afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
});

const layerFor = (dataDir: string | undefined) =>
    DataDirectory.layer.pipe(Layer.provide(Layer.succeed(AppConfig, { ...defaultAppConfig, dataDir })));

const createIn = (dataDir: string) => DataDirectory.use(({ create }) => create).pipe(Effect.provide(layerFor(dataDir)));

test("creates the directory with its subdirectories, and keeps what is there", async () => {
    const dataDir = path.join(directory, "nested/data");
    await Effect.runPromise(createIn(dataDir));
    expect(fs.readdirSync(dataDir).sort()).toEqual(["docker-tls", "screenshots"]);

    const kept = path.join(dataDir, "screenshots/kept.png");
    fs.writeFileSync(kept, "");
    await Effect.runPromise(createIn(dataDir));
    expect(fs.existsSync(kept)).toBe(true);
});

test("says that it cannot create the directory", async () => {
    const file = path.join(directory, "file");
    fs.writeFileSync(file, "");
    const failure = await Effect.runPromise(createIn(path.join(file, "data")).pipe(Effect.flip));

    expect(failure.message).toStartWith("Cannot create the data directory: ENOTDIR");
    expect(failure.cause).toBeInstanceOf(Error);
});

test("is ./data/ without a choice, and only building it writes nothing", async () => {
    const paths = await Effect.runPromise(
        DataDirectory.useSync((service) => service.paths).pipe(Effect.provide(layerFor(undefined)))
    );
    expect(paths).toEqual(dataPathsIn("./data/"));

    const unused = path.join(directory, "unused");
    await Effect.runPromise(DataDirectory.useSync(() => undefined).pipe(Effect.provide(layerFor(unused))));
    expect(fs.existsSync(unused)).toBe(false);
});
