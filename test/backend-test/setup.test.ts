import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import { makeRepositories } from "@/../test/repositories";
import passwordHash from "@/server/password-hash";
import { Setup } from "@/server/services/setup";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";

const password = "correct horse battery staple 1";
const alreadyDone = {
    message: "iglo.monitor has been initialized. If you want to run setup again, please delete the database.",
    msgi18n: false,
};

let directory: string;
let store: SQLiteStore;
let runtime: ReturnType<typeof makeRepositories>;

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-setup-"));
    store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    runtime = makeRepositories(store);
});

afterEach(async () => {
    await runtime.dispose();
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
});

const isNeeded = () => runtime.runPromise(Setup.use((setup) => setup.isNeeded));
const create = (username: unknown, secret: unknown = password) =>
    runtime.runPromise(Setup.use((setup) => setup.createAccount(username, secret)));
const refusal = (username: unknown, secret?: unknown) =>
    runtime.runPromise(Effect.flip(Setup.use((setup) => setup.createAccount(username, secret ?? password))));
const usernames = () => store.getCol("SELECT username FROM user");

/** A low-cost hash, made after `before`. */
const hashAfter = (before: () => Promise<void>) =>
    spyOn(passwordHash, "generate").mockImplementationOnce(async (plain) => {
        await before();
        return Bun.password.hash(plain, { algorithm: "argon2id", memoryCost: 256, timeCost: 1 });
    });

test("only one of several calls hashes its password, and the account ends the setup", async () => {
    expect(await isNeeded()).toBe(true);
    const generate = hashAfter(async () => expect(await refusal("second")).toMatchObject(alreadyDone));
    try {
        await create(" first ");
        expect(generate).toHaveBeenCalledTimes(1);
    } finally {
        generate.mockRestore();
    }
    expect(await usernames()).toEqual(["first"]);
    expect(await isNeeded()).toBe(false);
    expect(await refusal("second")).toMatchObject(alreadyDone);
});

test("an account that another program adds meanwhile stays the only one", async () => {
    const generate = hashAfter(async () => {
        await store.exec("INSERT INTO user (username) VALUES ('other')");
    });
    try {
        expect(await refusal("first")).toMatchObject(alreadyDone);
    } finally {
        generate.mockRestore();
    }
    expect(await usernames()).toEqual(["other"]);
    expect(await isNeeded()).toBe(false);
});

test("an account that another program added before ends the setup, and no password is hashed", async () => {
    expect(await isNeeded()).toBe(true);
    await store.exec("INSERT INTO user (username) VALUES ('other')");
    const generate = spyOn(passwordHash, "generate");
    try {
        expect(await refusal("first")).toMatchObject(alreadyDone);
        expect(generate).not.toHaveBeenCalled();
    } finally {
        generate.mockRestore();
    }
    expect(await usernames()).toEqual(["other"]);
    expect(await isNeeded()).toBe(false);
});

test("a failed attempt lets the next one try again", async () => {
    await store.exec(
        "CREATE TRIGGER refuse BEFORE INSERT ON user WHEN NEW.username = 'refused' BEGIN SELECT RAISE(ABORT, 'no'); END"
    );
    const hash = hashAfter(async () => {});
    try {
        expect(await refusal("refused")).toMatchObject({ _tag: "SqliteError" });
        expect(await isNeeded()).toBe(true);
        hash.mockImplementationOnce(async () => "hash");
        await create("first");
    } finally {
        hash.mockRestore();
    }
    expect(await usernames()).toEqual(["first"]);
});

test("a server that starts with an account needs no setup", async () => {
    await store.exec("INSERT INTO user (username) VALUES ('owner')");
    expect(await isNeeded()).toBe(false);
    expect(await refusal("first")).toMatchObject(alreadyDone);
});
