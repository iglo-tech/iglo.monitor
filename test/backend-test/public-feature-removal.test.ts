import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { SQLQueryBindings } from "bun:sqlite";
import { copyFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { applySqlFile } from "@/db/schema/sql-utils";
import {
    upgrade001UpstreamBaselineSchema,
    upgrade001UpstreamBaselineData,
} from "@/db/schema/upgrades/001-upstream-baseline";
import { LATEST_SCHEMA_VERSION, SCHEMA_VERSION_KEY } from "@/server/db-migrations";
import type { StoredRow } from "@/server/sqlite-store";
import { Sqlite } from "@/server/services/sqlite";
import { hasColumn, hasTable } from "./starting-schemas";
import { connectRealtime, ctx, registerCleanup, startApp, stopApp } from "../integration-test/auth-security/harness";

const removedTables = [
    "group",
    "incident",
    "maintenance_status_page",
    "monitor_group",
    "status_page",
    "status_page_cname",
];
const template = join(import.meta.dirname, "../../out/kuma.db");
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");

registerCleanup();

function snapshot(db: Database) {
    const schema = db
        .query<{ name: string; tbl_name: string; type: string; sql: string | null }, []>(
            "SELECT name, tbl_name, type, sql FROM sqlite_schema ORDER BY name"
        )
        .all()
        .filter((object) => !removedTables.includes(object.tbl_name));
    const data = Object.fromEntries(
        schema
            .filter(({ type }) => type === "table")
            .map(({ name }) => {
                const quoted = '"' + name.replaceAll('"', '""') + '"';
                const rows =
                    name === "sqlite_sequence"
                        ? db
                              .query<{ name: string; seq: number }, []>(
                                  "SELECT name, seq FROM sqlite_sequence ORDER BY name"
                              )
                              .all()
                              .filter((row) => !removedTables.includes(row.name))
                        : db.query(`SELECT * FROM ${quoted} ORDER BY rowid`).all();
                return [name, rows];
            })
    );
    return { schema, data };
}

const isBinding = (value: unknown): value is SQLQueryBindings =>
    value === null || ["string", "number", "bigint", "boolean"].includes(typeof value) || ArrayBuffer.isView(value);

function bindingsOf(params: Array<unknown>) {
    return params.map((param) => {
        if (!isBinding(param)) {
            throw new TypeError(`SQLite cannot store this: ${String(param)}`);
        }
        return param;
    });
}

async function applyBaselineOnly(db: Database) {
    const statements = {
        exec: (sql: string, params: Array<unknown> = []) => {
            db.query(sql).run(...bindingsOf(params));
        },
        getAll: (sql: string, params: Array<unknown> = []) =>
            db.query<StoredRow, Array<SQLQueryBindings>>(sql).all(...bindingsOf(params)),
    };
    const sqlite = Sqlite.layerFromStore({
        exec: async (sql, params) => statements.exec(sql, params),
        getAll: async (sql, params) => statements.getAll(sql, params),
        transact: async (body) =>
            db.transaction(
                () =>
                    body({
                        ...statements,
                        query: statements.getAll,
                        nested: () => {
                            throw new Error("The upgrade does not nest transactions");
                        },
                    }).result
            )(),
    });
    await Effect.runPromise(
        Effect.gen(function* () {
            const service = yield* Sqlite;
            yield* upgrade001UpstreamBaselineSchema;
            yield* service.transaction(yield* upgrade001UpstreamBaselineData);
        }).pipe(Effect.provide(sqlite))
    );
}

test.each(["fresh", "upgraded iglo.monitor", "imported Uptime Kuma v2"] as const)(
    "%s starts with only owner tables",
    async (kind) => {
        ctx.dataDir = mkdtempSync(join(tmpdir(), "iglo-public-removal-"));
        const filename = join(ctx.dataDir, "kuma.db");
        const fresh = kind === "fresh";
        const upstream = kind === "imported Uptime Kuma v2";
        if (!fresh && !upstream) {
            copyFileSync(template, filename);
        }

        let expected;
        if (!fresh) {
            using db = new Database(filename);
            if (upstream) {
                applySqlFile(db, fixture("upstream-kuma-knex-endstate.sql"));
                db.run("UPDATE monitor SET active = 0");
                // Add the owner tables used by the legacy-public fixture to the minimal Knex fixture.
                using canonical = new Database(template, { readonly: true });
                for (const name of ["maintenance", "monitor_maintenance", "api_key"]) {
                    const definition = canonical
                        .query<{ sql: string }, [string]>("SELECT sql FROM sqlite_schema WHERE name = ?")
                        .get(name);
                    if (!definition) {
                        throw new Error(`Missing template table ${name}`);
                    }
                    db.run(definition.sql);
                }
            } else {
                db.run("UPDATE setting SET value = '1' WHERE key = ?", [SCHEMA_VERSION_KEY]);
                db.run("INSERT INTO user (id, username, password) VALUES (1, 'owner', 'synthetic')");
                db.run("INSERT INTO monitor (id, name, user_id, type, active) VALUES (1, 'Example', 1, 'manual', 0)");
            }

            // The Knex fixture uses an upstream monitor schema without a parent column.
            if (!hasColumn(db, "monitor", "parent")) {
                db.run("ALTER TABLE monitor ADD COLUMN parent INTEGER REFERENCES monitor(id) ON DELETE SET NULL");
            }
            db.run("INSERT INTO monitor (id, name, user_id, type, active) VALUES (10, 'Owner group', 1, 'group', 0)");
            db.run("UPDATE monitor SET parent = 10 WHERE id = 1");
            db.run("INSERT INTO api_key (id, name, key, user_id) VALUES (1, 'Example key', 'synthetic', 1)");
            db.run(
                "INSERT INTO maintenance (id, title, description, user_id, active, strategy) VALUES (1, 'Window', '', 1, 0, 'manual')"
            );
            db.run("INSERT INTO monitor_maintenance (monitor_id, maintenance_id) VALUES (1, 1)");
            applySqlFile(db, fixture("legacy-public-tables.sql"));
            db.run("INSERT INTO monitor_group (monitor_id, group_id) VALUES (1, 10)");
            db.run("INSERT INTO maintenance_status_page (status_page_id, maintenance_id) VALUES (10, 1)");
            db.run("INSERT INTO setting (key, value, type) VALUES ('entryPage', ?, 'general')", [
                JSON.stringify("statusPage-example"),
            ]);
            db.run("INSERT INTO setting (key, value) VALUES ('jwtSecret', 'synthetic-test-secret')");
            db.run("INSERT INTO setting (key, value) VALUES ('unrelated', ?)", [JSON.stringify("statusPage-example")]);
            db.run("CREATE TRIGGER monitor_test_trigger AFTER DELETE ON monitor BEGIN SELECT 1; END");
            expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);

            const control = join(ctx.dataDir, "control.db");
            db.run("VACUUM INTO ?", [control]);
            using previous = new Database(control);
            if (upstream) {
                await applyBaselineOnly(previous);
                previous.run('ALTER TABLE monitor_notification ADD COLUMN "last_notification_at" DATETIME');
                previous.run('ALTER TABLE monitor_notification ADD COLUMN "last_notification_attempt_at" DATETIME');
                previous.run("ALTER TABLE monitor DROP COLUMN resend_interval");
                previous.run("INSERT INTO setting (key, value) VALUES (?, ?)", [
                    SCHEMA_VERSION_KEY,
                    String(LATEST_SCHEMA_VERSION),
                ]);
            } else {
                previous.run("UPDATE setting SET value = ? WHERE key = ?", [
                    String(LATEST_SCHEMA_VERSION),
                    SCHEMA_VERSION_KEY,
                ]);
            }
            previous.run("UPDATE setting SET value = ? WHERE key = 'entryPage'", [JSON.stringify("dashboard")]);
            expected = snapshot(previous);
        }

        const port = await startApp();
        const origin = `http://127.0.0.1:${port}`;
        const root = await fetch(origin, { redirect: "manual", headers: { Host: "status.example.invalid" } });
        expect(root.status).toBe(302);
        expect(root.headers.get("location")).toBe("/dashboard");
        if (fresh) {
            const socket = await connectRealtime(port, {});
            expect(await socket.exchange("needSetup")).toBe(true);
        }
        await stopApp({ discard: true });
        using upgraded = new Database(filename, { readonly: true });
        for (const table of removedTables) {
            expect(hasTable(upgraded, table), table).toBe(false);
        }
        expect(upgraded.query("PRAGMA quick_check").values()).toEqual([["ok"]]);
        expect(upgraded.query("PRAGMA foreign_key_check").all()).toEqual([]);
        if (expected) {
            expect(snapshot(upgraded)).toEqual(expected);
        }
    },
    120_000
);

test("production serves only the login/setup shell, app assets, and token-authenticated push before login", async () => {
    ctx.dataDir = mkdtempSync(join(tmpdir(), "iglo-public-routes-"));
    const port = await startApp();
    const origin = `http://127.0.0.1:${port}`;
    const removed = [
        "/status",
        "/status/",
        "/status/example",
        "/status/example/rss",
        "/status-page",
        "/add-status-page",
        "/manage-status-page",
        "/api/entry-page",
        "/api/status-page",
        "/api/status-page/example",
        "/api/status-page/heartbeat/example",
        "/api/status-page/example/manifest.json",
        "/api/status-page/example/incident-history",
        "/api/status-page/example/badge",
        "/api/badge/1/status",
        "/api/badge/1/uptime/24h",
        "/api/badge/1/ping",
        "/api/badge/1/avg-response/24h",
        "/api/badge/1/cert-exp",
        "/api/badge/1/response",
        "/metrics",
        "/upload/logo1.png",
        "/screenshots/example.png",
        "/robots.txt",
        "/.well-known/change-password",
        "/test-webhook",
        "/test-x-www-form-urlencoded",
        "/_e2e/sqlite-snapshot-state",
        "/_e2e/take-sqlite-snapshot",
        "/_e2e/restore-sqlite-snapshot",
        "/missing",
    ];
    for (const host of [`127.0.0.1:${port}`, "status.example.invalid"]) {
        for (const method of ["GET", "HEAD", "POST"]) {
            for (const route of removed) {
                const response = await fetch(origin + route, {
                    method,
                    headers: { Host: host, Accept: "text/html", "X-Forwarded-Host": "status.example.invalid" },
                });
                expect(response.status, `${method} ${route} on ${host}`).toBe(404);
                await response.body?.cancel();
            }
        }
    }

    const login = await fetch(origin + "/dashboard");
    const shell = await login.text();
    expect(shell).toContain('<meta name="robots" content="noindex, nofollow"');
    expect(login.status).toBe(200);
    expect(await (await fetch(origin + "/setup")).text()).toBe(shell);
    expect((await fetch(origin + "/favicon.ico")).status).toBe(200);
    const script = shell.match(/<script[^>]+src="([^"]+)"/)?.[1];
    if (script) {
        expect((await fetch(origin + script)).headers.get("content-type")).toContain("javascript");
    }

    const push = await fetch(origin + "/api/push/missing");
    expect(push.status).toBe(404);
    expect(await push.json()).toMatchObject({ ok: false });
    using db = new Database(join(ctx.dataDir, "kuma.db"));
    db.run(
        "INSERT INTO monitor (name, type, active, interval, retry_interval, push_token) VALUES ('Example push', 'push', 1, 60, 60, 'synthetic-push-token')"
    );
    const recorded = await fetch(origin + "/api/push/synthetic-push-token?status=up&ping=1");
    expect(recorded.status).toBe(200);
    expect(await recorded.json()).toEqual({ ok: true });
    expect(db.query("SELECT msg, status, ping FROM heartbeat").get()).toEqual({ msg: "OK", status: 1, ping: 1 });
    const socket = await connectRealtime(port, {});
    for (const [event, ...args] of [
        ["getSettings"],
        ["getMonitor", 1],
        ["getMonitorScreenshot", 1],
        ["getMaintenanceList"],
        ["getAPIKeyList"],
    ] as const) {
        expect(await socket.request(event, ...args), event).toMatchObject({ ok: false });
    }
}, 120_000);
