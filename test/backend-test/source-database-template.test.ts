import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
    appendFileSync,
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reservePort } from "../integration-test/auth-security/harness";

const projectRoot = join(import.meta.dirname, "../..");
let checkout: string;

// A private copy of the sources: these tests remove the template and edit the schema.
beforeAll(() => {
    checkout = mkdtempSync(join(tmpdir(), "iglo-source-template-"));
    for (const entry of ["src", "scripts/build/generate-kuma-db.ts", "package.json", "tsconfig.json"]) {
        cpSync(join(projectRoot, entry), join(checkout, entry), { recursive: true });
    }
    symlinkSync(join(projectRoot, "node_modules"), join(checkout, "node_modules"));
});

afterAll(() => rmSync(checkout, { recursive: true, force: true }));

async function startAndStop(dataDir: string, cwd = checkout) {
    const port = reservePort();
    const server = Bun.spawn(
        [
            process.execPath,
            join(checkout, "src/server/server.ts"),
            "--host=127.0.0.1",
            `--port=${port}`,
            `--data-dir=${dataDir}`,
        ],
        { cwd, env: { ...process.env, NODE_ENV: "development" }, stdout: "ignore", stderr: "pipe" }
    );
    const stderr = new Response(server.stderr).text();
    try {
        const deadline = Date.now() + 30_000;
        let ready = false;
        while (!ready && server.exitCode === null && Date.now() < deadline) {
            ready = await fetch(`http://127.0.0.1:${port}/`, { redirect: "manual" }).then(
                () => true,
                () => false
            );
            await Bun.sleep(50);
        }
        if (!ready) {
            server.kill("SIGKILL");
            throw new Error(`Server did not start: ${await stderr}`);
        }
    } finally {
        server.kill("SIGKILL");
        await server.exited;
    }
}

function tables(dataDir: string) {
    using db = new Database(join(checkout, dataDir, "kuma.db"));
    return db
        .query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table'")
        .all()
        .map((row) => row.name);
}

test("a source run creates a new database without a prepared template", async () => {
    await startAndStop("missing");
    expect(tables("missing")).toContain("monitor");
}, 60_000);

test("a source run does not copy a template older than the schema", async () => {
    const generated = Bun.spawnSync([process.execPath, "scripts/build/generate-kuma-db.ts"], { cwd: checkout });
    expect(generated.exitCode).toBe(0);
    appendFileSync(join(checkout, "src/db/schema/current.sql"), "\nCREATE TABLE schema_probe (id integer);\n");
    await startAndStop("stale");
    expect(tables("stale")).toContain("schema_probe");
}, 60_000);

test("a source run started elsewhere uses the checkout template", async () => {
    const elsewhere = join(checkout, "elsewhere");
    mkdirSync(join(elsewhere, "out"), { recursive: true });
    {
        using foreign = new Database(join(elsewhere, "out/kuma.db"));
        foreign.run("CREATE TABLE foreign_marker (id integer)");
    }
    await startAndStop(join(checkout, "from-elsewhere"), elsewhere);
    expect(tables("from-elsewhere")).toContain("monitor");
    expect(tables("from-elsewhere")).not.toContain("foreign_marker");
}, 60_000);

test("a failed generation leaves no temporary file", () => {
    const schema = join(checkout, "src/db/schema/current.sql");
    const original = readFileSync(schema, "utf8");
    appendFileSync(schema, "\nNOT VALID SQL;\n");
    try {
        const generated = Bun.spawnSync([process.execPath, "run", "build:kuma-db"], { cwd: checkout });
        expect(generated.exitCode).not.toBe(0);
        expect(readdirSync(join(checkout, "out")).filter((file) => file.endsWith(".tmp"))).toEqual([]);
    } finally {
        writeFileSync(schema, original);
    }
}, 60_000);

test("a source run leaves an existing database alone", async () => {
    await startAndStop("existing");
    {
        using db = new Database(join(checkout, "existing/kuma.db"));
        db.run("CREATE TABLE owner_data (value text)");
        db.run("INSERT INTO owner_data VALUES ('kept')");
    }
    rmSync(join(checkout, "out"), { recursive: true });

    await startAndStop("existing");

    expect(existsSync(join(checkout, "out"))).toBe(false);
    using db = new Database(join(checkout, "existing/kuma.db"));
    expect(db.query("SELECT value FROM owner_data").values()).toEqual([["kept"]]);
}, 60_000);
