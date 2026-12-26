import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { ContractServer, credentials, projectRoot, record, string } from "./harness";
import type { Fields } from "./harness";
import { manualMaintenance, monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

type Column = { name: string; type: string; notnull: number; dflt_value: string | null; pk: number };
/** Opens the database of a server, or a seed for one, for writing. */
function write<T>(databasePath: string, action: (database: Database) => T) {
    const database = new Database(databasePath, { create: true, strict: true });
    database.run("PRAGMA busy_timeout = 5000");
    try {
        return action(database);
    } finally {
        database.close();
    }
}

function schema(server: ContractServer) {
    const tables = server.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
    return Object.fromEntries(
        tables.map(({ name }) => {
            const table = string(name);
            const columns = server
                .query(`PRAGMA table_info("${table}")`)
                .map(({ name: column, type, notnull, dflt_value, pk }) =>
                    [
                        column,
                        String(type).toLowerCase(),
                        notnull && "not null",
                        dflt_value !== null && `default ${dflt_value}`,
                        pk && "primary key",
                    ]
                        .filter(Boolean)
                        .join(" ")
                );
            const keys = server
                .query(`PRAGMA foreign_key_list("${table}")`)
                .map(
                    (key) =>
                        `${key.from} -> ${key.table}.${key.to ?? "id"} on update ${key.on_update} on delete ${key.on_delete}`
                )
                .sort();
            const indexes = server
                .query(`PRAGMA index_list("${table}")`)
                .map(({ name: index, unique, partial }) => {
                    const indexed = server.query(`PRAGMA index_info("${string(index)}")`).map((column) => column.name);
                    return `${index} (${indexed.join(", ")})${unique ? " unique" : ""}${partial ? " partial" : ""}`;
                })
                .sort();
            return [table, { columns, keys, indexes }];
        })
    );
}

const version = (server: ContractServer) =>
    server.row("SELECT value FROM setting WHERE key = 'buna_schema_version'")?.value;

test("a fresh kuma.db has the pinned tables, columns, keys and indexes", async () => {
    const server = await ContractServer.start();
    await server.during(async () => {
        expect(schema(server)).toMatchSnapshot();
        expect(version(server)).toBe("4");
        expect(server.query("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
        expect(server.query("PRAGMA journal_mode")).toEqual([{ journal_mode: "wal" }]);
    });
});

test("records of a table with a column that the application does not know can be edited, and keep its value", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const tag = record(record(await client.request("addTag", { name: "before", color: "#000000" })).tag);
        const monitor = monitorPayload({ type: "manual", name: "before" });
        const { monitorID } = record(await client.request("add", monitor));
        const hook = { name: "before", type: "webhook" };
        const { id: hookID } = record(await client.request("addNotification", hook, null));
        const maintenance = { ...manualMaintenance, title: "before" };
        const { maintenanceID } = record(await client.request("addMaintenance", maintenance, { monitors: [] }));
        await client.request("setSettings", { serverTimezone: "UTC" }, "");

        const names = { tag: "name", monitor: "name", notification: "name", maintenance: "title" };
        const tables = [...Object.keys(names), "setting"];
        await server.restart(() =>
            write(server.databasePath, (database) => {
                for (const table of tables) {
                    database.run(`ALTER TABLE ${table} ADD note TEXT`);
                    database.run(`UPDATE ${table} SET note = 'keep'`);
                }
            })
        );

        const next = await server.connect();
        await next.login();
        const edits: Array<[string, ...Array<unknown>]> = [
            ["editTag", { ...tag, name: "after" }],
            ["editMonitor", { ...monitor, id: monitorID, name: "after" }],
            ["addNotification", { ...hook, name: "after" }, hookID],
            ["editMaintenance", { ...maintenance, id: maintenanceID, title: "after" }, { monitors: [] }],
            ["setSettings", { serverTimezone: "Europe/Warsaw" }, ""],
        ];
        for (const [event, ...args] of edits) {
            expect([event, await next.request(event, ...args)]).toMatchObject([event, { ok: true }]);
        }
        for (const [table, name] of Object.entries(names)) {
            expect([table, server.query(`SELECT ${name} AS name, note FROM ${table}`)]).toEqual([
                table,
                [{ name: "after", note: "keep" }],
            ]);
        }
        expect(server.row("SELECT value, note FROM setting WHERE key = 'serverTimezone'")).toEqual({
            value: '"Europe/Warsaw"',
            note: "keep",
        });
        expect(await next.request("add", { ...monitor, name: "new" })).toMatchObject({ ok: true });
        expect(server.row("SELECT note FROM monitor WHERE name = 'new'")).toEqual({ note: null });
    });
});

test("a save stores the timezone once, so nothing can refuse it after the settings are stored", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        write(server.databasePath, (database) =>
            database.run(`CREATE TRIGGER once BEFORE UPDATE ON setting
                WHEN OLD.key = 'serverTimezone' AND OLD.value = NEW.value
                BEGIN SELECT RAISE(ABORT, 'stored twice'); END`)
        );
        const mark = client.mark();
        expect(await client.request("setSettings", { serverTimezone: "Asia/Tokyo" }, "")).toMatchObject({ ok: true });
        expect((await client.next(mark, "info"))[0]).toMatchObject({
            serverTimezone: "Asia/Tokyo",
            serverTimezoneOffset: "+09:00",
        });
    });
});

test("a new monitor is refused as a whole if an unknown column needs a value", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const { id } = record(await client.request("addNotification", { name: "Hook", type: "webhook" }, null));
        await server.restart(() =>
            write(server.databasePath, (database) => {
                // SQLite gets such a column only with a new table.
                const sql =
                    "SELECT sql FROM sqlite_master WHERE tbl_name = 'monitor' AND sql IS NOT NULL ORDER BY type DESC";
                const [table, ...rest] = database.query<{ sql: string }, []>(sql).all();
                database.run("PRAGMA foreign_keys = OFF");
                database.run("DROP TABLE monitor");
                database.run(table.sql.replace("(", "(note TEXT NOT NULL, "));
                rest.forEach((index) => database.run(index.sql));
            })
        );
        const next = await server.connect();
        await next.login();
        const monitor = monitorPayload({ type: "manual", notificationIDList: { [String(id)]: true } });
        expect(await next.request("add", monitor)).toEqual({
            ok: false,
            msg: "NOT NULL constraint failed: monitor.note",
        });
        expect(server.query("SELECT id FROM monitor")).toEqual([]);
        expect(server.query("SELECT id FROM monitor_notification")).toEqual([]);
    });
});

const now = new Date();
const recently = now.toISOString().replace("T", " ").replace("Z", "");
const token = "kuma-push-token";

// The server parses these columns, or the schema checks them.
const parsed = {
    parent: null,
    accepted_statuscodes_json: '["200-299"]',
    conditions: "[]",
    kafka_producer_brokers: '["kafka.test:9092"]',
    kafka_producer_sasl_options: '{"mechanism":"None"}',
    rabbitmq_nodes: '["https://rabbit.test"]',
    snmp_version: "3",
};

/** Rows that need a real value. Every other column of every table gets a value from its name. */
type Seed = Record<string, string | number | null>;

const seedRows = {
    user: [{ id: 1, username: credentials.username, active: 1, twofa_status: 0, timezone: "UTC" }],
    monitor: [
        {
            ...parsed,
            id: 1,
            name: "Everything",
            type: "http",
            active: 0,
            url: "https://monitored.test/",
            resend_interval: 3,
            interval: 90,
            domain_expiry_notification: 1,
            json_path_operator: "contains",
        },
        {
            ...parsed,
            id: 2,
            name: "Push",
            type: "push",
            active: 1,
            push_token: token,
            interval: 3600,
            domain_expiry_notification: 0,
        },
        { ...parsed, id: 3, name: "Game", type: "gamedig", active: 0, game: "7d2d", domain_expiry_notification: 0 },
        {
            ...parsed,
            id: 4,
            name: "Unsupported domain",
            type: "ping",
            active: 0,
            hostname: "host.internal",
            domain_expiry_notification: 1,
        },
    ],
    notification: [
        {
            id: 1,
            name: "Hook",
            active: 1,
            config: JSON.stringify({
                name: "Hook",
                type: "webhook",
                webhookURL: "https://hook.test/",
                webhookContentType: "json",
            }),
        },
        {
            id: 2,
            name: "LINE Notify",
            active: 1,
            config: JSON.stringify({ type: "LineNotify", lineNotifyAccessToken: "old" }),
        },
    ],
    monitor_notification: [
        { id: 1, monitor_id: 1, notification_id: 1 },
        { id: 2, monitor_id: 1, notification_id: 2 },
    ],
    heartbeat: [
        { id: 1, monitor_id: 1, status: 0, important: 1, down_count: 0, time: recently, ping: 12, response: null },
        { id: 2, monitor_id: 2, status: 1, important: 1, down_count: 0, time: recently, ping: 34, response: null },
    ],
    setting: [
        { id: 1, key: "jwtSecret", value: '"seeded-secret"', type: null },
        { id: 2, key: "entryPage", value: '"statusPage-public"', type: "general" },
        { id: 3, key: "serverTimezone", value: '"Asia/Tokyo"', type: "general" },
        { id: 4, key: "initServerTimezone", value: "true", type: null },
        { id: 5, key: "keepDataPeriodDays", value: "180", type: "general" },
    ],
    maintenance: [
        {
            id: 1,
            active: 1,
            strategy: "manual",
            weekdays: "[]",
            days_of_month: "[]",
            timezone: "UTC",
            start_date: null,
            end_date: null,
        },
    ],
    proxy: [{ id: 1, protocol: "http", port: 8080, active: 1, default: 0, auth: 0 }],
    docker_host: [{ id: 1, docker_type: "tcp", docker_daemon: "tcp://docker.test:2375" }],
    api_key: [{ id: 1, active: 1, expires: null }],
    stat_minutely: [
        { id: 1, monitor_id: 2, timestamp: Math.floor(now.getTime() / 60_000) * 60, up: 1, down: 0, extras: null },
    ],
    stat_hourly: [
        { id: 1, monitor_id: 2, timestamp: Math.floor(now.getTime() / 3_600_000) * 3600, up: 1, down: 0, extras: null },
    ],
    stat_daily: [
        {
            id: 1,
            monitor_id: 2,
            timestamp: Math.floor(now.getTime() / 86_400_000) * 86_400,
            up: 1,
            down: 0,
            extras: null,
        },
    ],
    status_page: [{ id: 1, analytics_type: "google" }],
    monitor_tls_info: [{ id: 1, monitor_id: 1, info_json: "{}" }],
} satisfies Record<string, Array<Seed>>;

const seeds = new Map<string, Array<Seed>>(Object.entries(seedRows));
const removedTables = [
    "group",
    "incident",
    "maintenance_status_page",
    "monitor_group",
    "status_page",
    "status_page_cname",
];

function sample(table: string, { name, type }: Column, position: number) {
    if (name === "id" || /_id$|^docker_host$|^remote_browser$/.test(name)) {
        return 1;
    }
    if (/bool/i.test(type)) {
        return position % 2;
    }
    if (/int|real|float|double/i.test(type)) {
        return 1000 + position;
    }
    return /date/i.test(type) ? "2026-01-02 03:04:05" : `${table}.${name}`;
}

/** Writes a database as an Uptime Kuma release leaves it, with a value in every column. */
async function seed(databasePath: string, release: string) {
    const password = await Bun.password.hash(credentials.password, { algorithm: "bcrypt", cost: 4 });
    const file = path.join(projectRoot, "test/backend-test/fixtures/upstream-kuma-schemas", `${release}.sql`);
    write(databasePath, (database) => {
        database.run(fs.readFileSync(file, "utf8"));
        const tables = database
            .query<{ name: string }, []>(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
            )
            .all();
        for (const { name: table } of tables) {
            const columns = database.query<Column, []>(`PRAGMA table_info("${table}")`).all();
            for (const values of seeds.get(table) ?? [{}]) {
                const names = columns.map(({ name }) => `"${name}"`).join(", ");
                const row = columns.map((column, position) =>
                    table === "user" && column.name === "password"
                        ? password
                        : column.name in values
                          ? values[column.name]
                          : sample(table, column, position)
                );
                database
                    .query(`INSERT INTO "${table}" (${names}) VALUES (${row.map(() => "?").join(", ")})`)
                    .run(...row);
            }
        }
    });
}

function dumpSeed(databasePath: string) {
    return write(databasePath, (database) => {
        const tables = database
            .query<{ name: string }, []>(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
            )
            .all();
        return Object.fromEntries(
            tables.map(({ name }) => [name, database.query<Fields, []>(`SELECT * FROM "${name}" ORDER BY rowid`).all()])
        );
    });
}

/** Every seeded value that is different or gone in the upgraded database, as `table.id.column`. */
function changes(before: Record<string, Array<Fields>>, after: Record<string, Array<Fields>>) {
    const changed: Fields = {};
    for (const [table, rows] of Object.entries(before)) {
        if (table === "sqlite_sequence") {
            continue;
        }
        const upgraded = after[table];
        if (!upgraded) {
            changed[table] = "table removed";
            continue;
        }
        for (const [index, row] of rows.entries()) {
            const id = row.id ?? index;
            const match = "id" in row ? upgraded.find((candidate) => candidate.id === id) : upgraded[index];
            if (!match) {
                changed[`${table}.${id}`] = "row removed";
                continue;
            }
            for (const [column, value] of Object.entries(row)) {
                if (!(column in match)) {
                    changed[`${table}.${id}.${column}`] = "column removed";
                } else if (match[column] !== value) {
                    changed[`${table}.${id}.${column}`] = match[column];
                }
            }
        }
    }
    return changed;
}

describe("an Uptime Kuma database", () => {
    for (const release of ["2.0", "2.1", "2.4"]) {
        test.concurrent(`from ${release} is upgraded once, keeps its data, and works`, async () => {
            let before: Record<string, Array<Fields>> = {};
            const server = await ContractServer.start({
                seed: async (databasePath) => {
                    await seed(databasePath, release);
                    before = dumpSeed(databasePath);
                },
            });
            await server.during(async () => {
                const upgraded = server.dump();
                expect(version(server)).toBe("4");
                expect(server.query("PRAGMA foreign_key_check")).toEqual([]);
                expect(changes(before, upgraded)).toEqual({
                    ...Object.fromEntries(removedTables.map((table) => [table, "table removed"])),
                    // The interval was a number of checks per monitor. It becomes minutes per notification.
                    ...Object.fromEntries(
                        [1, 2, 3, 4].map((id) => [`monitor.${id}.resend_interval`, "column removed"])
                    ),
                    "notification.1.config": JSON.stringify({
                        ...record(JSON.parse(string(before.notification[0].config))),
                        resendInterval: 5,
                    }),
                    "monitor_notification.2": "row removed",
                    "notification.2": "row removed",
                    "monitor.3.game": "sdtd",
                    ...(release !== "2.0" && {
                        "monitor.1.domain_expiry_notification": 0,
                        "monitor.4.domain_expiry_notification": 0,
                    }),
                    "setting.2.value": '"dashboard"',
                });
                expect(upgraded.monitor_notification).toEqual([
                    {
                        id: 1,
                        monitor_id: 1,
                        notification_id: 1,
                        last_notification_at: recently,
                        last_notification_attempt_at: recently,
                    },
                ]);

                const client = await server.connect();
                const mark = client.mark();
                await client.login();
                const [list] = await client.next(mark, "monitorList");
                expect(Object.values(record(list)).map((monitor) => record(monitor).name)).toEqual(
                    expect.arrayContaining(["Everything", "Push", "Game", "Unsupported domain"])
                );
                const { monitor } = record(await client.request("getMonitor", 1));
                expect(monitor).toMatchObject({
                    url: "https://monitored.test/",
                    interval: 90,
                    basic_auth_user: "monitor.basic_auth_user",
                    kafkaProducerBrokers: ["kafka.test:9092"],
                    notificationIDList: { 1: true },
                    tags: [{ tag_id: 1, name: "tag.name" }],
                    maintenance: true,
                });
                const [, period, uptime] = await client.next(mark, "uptime", ([id]) => id === "2");
                expect([period, uptime]).toEqual([24, 1]);
                expect(await (await fetch(`${server.url}/api/push/${token}`)).json()).toEqual({ ok: true });
                expect(await client.request("add", monitorPayload({ type: "manual", active: false }))).toMatchObject({
                    ok: true,
                });
                client.close();

                const used = server.dump();
                await server.restart();
                expect(changes(used, server.dump())).toEqual({});
                const again = await server.connect();
                await again.login();
            });
        });
    }
});

/** Makes every write of one kind to a table fail, until the trigger is dropped. */
const failOn = (change: "INSERT" | "UPDATE" | "DELETE", table: string) =>
    `CREATE TRIGGER contract_failure BEFORE ${change} ON ${table} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`;
const dropFailure = "DROP TRIGGER contract_failure";

test("an upgrade that fails halfway leaves the data as it was, and works on the next start", async () => {
    const server = await ContractServer.prepare({ seed: (databasePath) => seed(databasePath, "2.4") });
    await server.during(async () => {
        const config = () => server.query("SELECT config FROM notification WHERE id = 1");
        const before = config();
        // Upgrade 003 changes the configurations first, then these rows, and drops the columns last.
        write(server.databasePath, (database) => database.run(failOn("UPDATE", "monitor_notification")));
        expect(await server.boot().then(() => "started", String)).toContain("The server exited with 1");
        expect(version(server)).toBe("2");
        expect(config()).toEqual(before);
        expect(server.query("SELECT resend_interval FROM monitor WHERE id = 1")).toEqual([{ resend_interval: 3 }]);

        write(server.databasePath, (database) => database.run(dropFailure));
        await server.boot();
        expect(version(server)).toBe("4");
        expect(record(JSON.parse(string(config()[0].config)))).toMatchObject({ resendInterval: 5 });
        expect(server.row("SELECT * FROM monitor WHERE id = 1")).not.toHaveProperty("resend_interval");
    });
});

test("a change that fails halfway stores nothing", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        for (const pushToken of ["first", "second"]) {
            await client.request("add", monitorPayload({ type: "push", pushToken, interval: 3600 }));
            await fetch(`${server.url}/api/push/${pushToken}`);
        }
        await client.request("add", monitorPayload({ type: "push", pushToken: "silent", interval: 3600 }));
        await client.request("addNotification", { name: "Unused", type: "webhook" }, null);
        const first = { monitors: [{ id: 1 }] };
        const second = { monitors: [{ id: 2 }] };
        await client.request("addMaintenance", { ...manualMaintenance, active: false }, first);

        const failed = { ok: false, msg: expect.stringContaining("injected failure") };
        const ask =
            (event: string, ...args: Array<unknown>) =>
            async () => {
                expect(await client.request(event, ...args)).toEqual(failed);
            };
        const edited = { ...manualMaintenance, id: 1, title: "Edited" };
        const silent = monitorPayload({ type: "push", pushToken: "silent", interval: 3600 });
        const cases: Array<[string, () => Promise<void>]> = [
            [failOn("INSERT", "monitor"), ask("add", { ...silent, pushToken: "third" })],
            [failOn("UPDATE", "monitor"), ask("editMonitor", { ...silent, id: 3, notificationIDList: { 1: true } })],
            [failOn("INSERT", "monitor_maintenance"), ask("addMaintenance", manualMaintenance, second)],
            [failOn("INSERT", "monitor_maintenance"), ask("editMaintenance", edited, second)],
            [failOn("INSERT", "monitor_maintenance"), ask("addMonitorMaintenance", 1, second.monitors)],
            [failOn("DELETE", "stat_daily"), ask("clearHeartbeats", 1)],
            [failOn("DELETE", "stat_daily"), ask("clearStatistics")],
            [
                failOn("INSERT", "stat_daily"),
                async () => {
                    const { ok } = await fetch(`${server.url}/api/push/silent`);
                    expect(ok).toBe(false);
                },
            ],
        ];
        const stored = server.dump();
        for (const [failure, change] of cases) {
            write(server.databasePath, (database) => database.run(failure));
            await change();
            write(server.databasePath, (database) => database.run(dropFailure));
            expect({ failure, stored: server.dump() }).toEqual({ failure, stored });
        }
        // The server is still able to write.
        expect(await client.request("clearStatistics")).toEqual({ ok: true });
        expect(server.query("SELECT * FROM heartbeat")).toEqual([]);
    });
});

const columnNames = (server: ContractServer) =>
    Object.entries(schema(server)).flatMap(([table, { columns }]) =>
        columns.map((column) => `${table}.${column.split(" ")[0]}`)
    );

test("an upgraded database has every table and column of a fresh one", async () => {
    const [fresh, upgraded] = await Promise.all([
        ContractServer.start(),
        ContractServer.start({ seed: (databasePath) => seed(databasePath, "2.0") }),
    ]);
    await fresh.during(() =>
        upgraded.during(async () => {
            const names = new Set(columnNames(upgraded));
            expect(columnNames(fresh).filter((column) => !names.has(column))).toEqual([]);
        })
    );
});
