import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applySqlFile } from "@/db/schema/sql-utils";
import { projectRoot } from "@/../test/integration-test/server-process";

const TIME_LIMIT = 40_000;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-admin-scripts-"));

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const owner = {
    username: "admin",
    password: "old-hash",
    twofa_status: 1,
    twofa_secret: "secret",
    twofa_last_token: "123456",
};

/** A data directory whose database has one user, or a session secret only. */
function createDataDirectory({
    user = true,
    create = (file: string) => fs.copyFileSync(path.join(projectRoot, "out/kuma.db"), file),
} = {}) {
    const directory = fs.mkdtempSync(path.join(root, "data-"));
    const file = path.join(directory, "kuma.db");
    create(file);
    using db = new Database(file);
    db.run("INSERT INTO setting (key, value) VALUES ('jwtSecret', 'old-secret')");
    if (user) {
        db.run(
            "INSERT INTO user (username, password, active, twofa_status, twofa_secret, twofa_last_token) VALUES (?, ?, 1, ?, ?, ?)",
            Object.values(owner)
        );
    }
    return directory;
}

function stored(directory: string) {
    using db = new Database(path.join(directory, "kuma.db"));
    const setting = (key: string) =>
        db.query<{ value: string }, [string]>("SELECT value FROM setting WHERE key = ?").get(key)?.value;
    return {
        user: db
            .query<typeof owner, []>(
                "SELECT username, password, twofa_status, twofa_secret, twofa_last_token FROM user"
            )
            .get(),
        jwtSecret: setting("jwtSecret"),
        version: setting("buna_schema_version"),
    };
}

/** Runs a script and gives each answer once its question is on the screen. */
async function run(script: string, directory: string, args: Array<string> = [], answers: Array<[string, string]> = []) {
    await using child = Bun.spawn(
        [process.execPath, `scripts/admin/${script}.ts`, `--data-dir=${directory}`, ...args],
        {
            cwd: projectRoot,
            env: { ...process.env, NODE_ENV: "production", TEST_BACKEND: undefined, DATA_DIR: undefined },
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
        }
    );
    const stderr = new Response(child.stderr).text();
    let output = "";
    let read = 0;
    const waiting = answers.slice();
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
        output += chunk;
        const [question, answer] = waiting[0] ?? [];
        const asked = question === undefined ? -1 : output.indexOf(question, read);
        if (asked !== -1) {
            read = asked + String(question).length;
            waiting.shift();
            void child.stdin.write(`${answer}\n`);
            void child.stdin.flush();
        }
    }
    expect(waiting).toEqual([]);
    return { exitCode: await child.exited, output, errors: await stderr };
}

const files = (directory: string) => fs.readdirSync(directory).filter((name) => name.startsWith("kuma.db"));

const scripts = ["reset-password", "remove-2fa"];

describe("reset-password", () => {
    test.concurrent(
        "stores a new password hash and a new session secret",
        async () => {
            const directory = createDataDirectory();

            const { exitCode, output, errors } = await run("reset-password", directory, ["--new-password=New-pass1"]);

            expect(exitCode).toBe(0);
            expect(output).toContain("Found user: admin");
            expect(output).toContain("Password reset successfully.");
            expect(output).toEndWith("Finished.\n");
            expect(errors).toContain("JWT secret was reset.");
            // The end of the process would close it too, but without a message if that fails.
            expect(output).toContain("Database closed");
            expect(files(directory)).toEqual(["kuma.db"]);
            const { user, jwtSecret } = stored(directory);
            expect(user).toEqual({ ...owner, password: expect.stringMatching(/^\$argon2id\$/) });
            expect(await Bun.password.verify("New-pass1", String(user?.password))).toBe(true);
            expect(jwtSecret).toHaveLength(64);
        },
        TIME_LIMIT
    );

    test.concurrent(
        "asks again after a weak password and after a wrong confirmation",
        async () => {
            const directory = createDataDirectory();

            const { exitCode, output } = await run(
                "reset-password",
                directory,
                [],
                [
                    ["New Password: ", "weak"],
                    ["Password is too weak, please try again.\nNew Password: ", "First-pass1"],
                    ["Confirm New Password: ", "Other-pass1"],
                    ["Passwords do not match, please try again.\nNew Password: ", "Second-pass1"],
                    ["Confirm New Password: ", "Second-pass1"],
                ]
            );

            expect(exitCode).toBe(0);
            expect(output).toContain("Password reset successfully.");
            expect(await Bun.password.verify("Second-pass1", String(stored(directory).user?.password))).toBe(true);
        },
        TIME_LIMIT
    );

    test.concurrent.each([
        ["a dry run", ["--dry-run", "--new-password=New-pass1"], "Warning: the password might be stored", 0],
        ["a weak password in the argument", ["--new-password=weak"], "Error: Password is too weak", 1],
    ])(
        "%s changes nothing",
        async (_name, args, message, code) => {
            const directory = createDataDirectory();

            const { exitCode, output, errors } = await run("reset-password", directory, args);

            expect(exitCode).toBe(code);
            expect(output).toEndWith("Finished.\n");
            expect(errors).toContain(message);
            expect(errors).not.toContain("JWT secret was reset.");
            expect(stored(directory)).toMatchObject({ user: owner, jwtSecret: "old-secret" });
        },
        TIME_LIMIT
    );
});

test.concurrent.each([
    ["reset-password", ["--new-password=New-pass1"], []],
    ["remove-2fa", [], [["[y/N]", "y"]]],
] satisfies Array<[string, Array<string>, Array<[string, string]>]>)(
    "%s ends with 1 and changes nothing while another process holds the write lock",
    async (script, args, answers) => {
        const directory = createDataDirectory();
        using other = new Database(path.join(directory, "kuma.db"));
        other.run("PRAGMA journal_mode = WAL");
        other.run("BEGIN IMMEDIATE");

        const { exitCode, errors } = await run(script, directory, args, answers);

        other.run("ROLLBACK");
        expect(exitCode).toBe(1);
        expect(errors).toContain("Error: database is locked");
        expect(stored(directory)).toMatchObject({ user: owner, jwtSecret: "old-secret" });
    },
    TIME_LIMIT
);

describe("remove-2fa", () => {
    test.concurrent.each([
        ["y", { ...owner, twofa_status: 0, twofa_secret: null, twofa_last_token: null }],
        ["Y", { ...owner, twofa_status: 0, twofa_secret: null, twofa_last_token: null }],
        ["n", owner],
        ["", owner],
    ])(
        "the answer %p",
        async (answer, user) => {
            const directory = createDataDirectory();

            const { exitCode, output } = await run(
                "remove-2fa",
                directory,
                [],
                [["Are you sure want to remove 2FA? [y/N]", answer]]
            );

            expect(exitCode).toBe(0);
            expect(output).toContain("Found user: admin");
            expect(output.includes("2FA has been removed successfully.")).toBe(user !== owner);
            expect(output).toEndWith("Finished.\n");
            expect(output).toContain("Database closed");
            expect(files(directory)).toEqual(["kuma.db"]);
            expect(stored(directory)).toMatchObject({ user, jwtSecret: "old-secret" });
        },
        TIME_LIMIT
    );
});

describe.each(scripts)("%s", (script) => {
    test.concurrent(
        "says that there is no user, also when it has to create the database",
        async () => {
            const missing = path.join(root, `missing-${script}`);
            for (const directory of [createDataDirectory({ user: false }), missing]) {
                const { exitCode, output, errors } = await run(script, directory);

                expect(exitCode).toBe(1);
                expect(errors).toContain("Error: user not found, have you installed?");
                expect(output).toEndWith("Finished.\n");
                expect(stored(directory).user).toBeNull();
            }
        },
        TIME_LIMIT
    );

    test.concurrent(
        "upgrades an older database first",
        async () => {
            const schema = path.join(projectRoot, "test/backend-test/fixtures/upstream-kuma-schemas/2.0.sql");
            const directory = createDataDirectory({
                create: (file) => {
                    using db = new Database(file, { create: true });
                    applySqlFile(db, fs.readFileSync(schema, "utf8"));
                },
            });
            const [args, answers]: [Array<string>, Array<[string, string]>] =
                script === "remove-2fa" ? [[], [["[y/N]", "y"]]] : [["--new-password=New-pass1"], []];

            const { exitCode } = await run(script, directory, args, answers);

            expect(exitCode).toBe(0);
            expect(stored(directory).version).toBe("4");
            expect(stored(directory).user).not.toEqual(owner);
        },
        TIME_LIMIT
    );

    test.concurrent(
        "a damaged database ends it with 1 and stays as it is",
        async () => {
            const directory = fs.mkdtempSync(path.join(root, "damaged-"));
            const file = path.join(directory, "kuma.db");
            const content = "not a database".repeat(1000);
            fs.writeFileSync(file, content);

            const { exitCode, output, errors } = await run(script, directory);

            expect(exitCode).toBe(1);
            expect(errors).toContain("file is not a database");
            expect(output).not.toContain("Finished.");
            expect(fs.readFileSync(file, "utf8")).toBe(content);
        },
        TIME_LIMIT
    );
});
