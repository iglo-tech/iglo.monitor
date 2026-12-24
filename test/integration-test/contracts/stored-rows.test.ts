import { expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ContractServer, credentials, record } from "./harness";

/** Rows that the application would not write, but that an import or another program can leave in `kuma.db`. */

setDefaultTimeout(60_000);

/** Starts a server with an account, whose database gets these rows. */
async function startWith(...statements: Array<string>) {
    const { server } = await ContractServer.startWithAdmin();
    const write = () => {
        const database = new Database(server.databasePath, { strict: true });
        for (const statement of statements) {
            database.run(statement);
        }
        database.close();
    };
    return { server, restart: () => server.restart(write) };
}

test.concurrent("odd values of the small tables are listed as they are, next to the usual ones", async () => {
    const usual = "'2026-01-01 00:00:00'";
    const { server, restart } = await startWith(
        "INSERT INTO tag (id, name, color, created_date) VALUES (1, '', 'no color', 'x')",
        `INSERT INTO tag (id, name, color, created_date) VALUES (2, 'usual', '#000000', ${usual})`,
        "INSERT INTO docker_host (id, user_id) VALUES (1, 1)",
        "INSERT INTO docker_host (id, user_id, docker_daemon, docker_type, name) VALUES (2, 1, '/x', 'socket', 'usual')",
        "INSERT INTO remote_browser (id, user_id, name, url) VALUES (1, 1, '', ''), (2, 1, 'usual', 'ws://b.test')",
        `INSERT INTO proxy (id, user_id, protocol, host, port, auth, active, "default", created_date)
         VALUES (1, 1, 'gopher', '', 'http-alt', 'yes', 'no', 2, 'x'), (2, 1, 'http', 'p.test', 80, 0, 1, 0, ${usual})`,
        `INSERT INTO api_key (id, key, name, user_id, created_date, active, expires)
         VALUES (1, 'k', '', 1, 'x', 'yes', 'not a date'), (2, 'k', 'usual', 1, ${usual}, 1, '2026-02-01 00:00:00')`,
        `INSERT INTO notification (id, name, user_id, config, is_default, active)
         VALUES (1, NULL, 1, NULL, 'yes', 'yes'), (2, 'usual', 1, 'not json', 1, 1)`
    );
    await server.during(async () => {
        await restart();
        const client = await server.connect();
        await client.login();
        const list = async (event: string) => (await client.next(0, event))[0];
        expect(await client.request("getTags")).toEqual({
            ok: true,
            tags: [
                { id: 1, name: "", color: "no color" },
                { id: 2, name: "usual", color: "#000000" },
            ],
        });
        expect(await list("dockerHostList")).toEqual([
            { id: 1, userID: 1, dockerDaemon: null, dockerType: null, name: null },
            { id: 2, userID: 1, dockerDaemon: "/x", dockerType: "socket", name: "usual" },
        ]);
        expect(await list("remoteBrowserList")).toEqual([
            { id: 1, url: "", name: "" },
            { id: 2, url: "ws://b.test", name: "usual" },
        ]);
        const login = { user_id: 1, username: null, password: null };
        const created = "2026-01-01 00:00:00";
        expect(await list("proxyList")).toEqual([
            {
                ...login,
                id: 1,
                protocol: "gopher",
                host: "",
                port: "http-alt",
                auth: "yes",
                active: "no",
                default: 2,
                created_date: "x",
            },
            {
                ...login,
                id: 2,
                protocol: "http",
                host: "p.test",
                port: 80,
                auth: 0,
                active: 1,
                default: 0,
                created_date: created,
            },
        ]);
        const key = { userID: 1, status: "active" };
        expect(await list("apiKeyList")).toEqual([
            { ...key, id: 1, name: "", createdDate: "x", active: "yes", expires: "not a date" },
            {
                ...key,
                id: 2,
                name: "usual",
                createdDate: created,
                active: 1,
                expires: "2026-02-01 00:00:00",
                status: "expired",
            },
        ]);
        expect(await list("notificationList")).toEqual([
            { id: 1, name: null, user_id: 1, config: null, is_default: "yes", isDefault: false, active: false },
            { id: 2, name: "usual", user_id: 1, config: "not json", is_default: 1, isDefault: true, active: true },
        ]);
    });
});

const badPattern = (pattern: string) => ({
    status: "unknown",
    startError: `CronPattern: invalid configuration format ('${pattern}'), exactly five, six, or seven space separated parts are required.`,
    timeslotList: [],
});

const unknownZone = { timezone: "Asia/Tokyo", timezoneOffset: "+09:00", timezoneOption: "Mars/Base" };

test.concurrent("a maintenance that cannot start says why, and the others run", async () => {
    const { server, restart } = await startWith(
        `INSERT OR REPLACE INTO setting ("key", value, type) VALUES ('serverTimezone', '"Asia/Tokyo"', 'general')`,
        `INSERT INTO maintenance (id, title, description, user_id, strategy, cron, duration, timezone)
         VALUES (1, 'pattern', '', 1, 'cron', 'not a pattern', 60, 'UTC'),
                (2, 'strategy', '', 1, 'someday', NULL, NULL, 'UTC'),
                (3, 'zone', '', 1, 'manual', NULL, NULL, 'Mars/Base')`,
        `INSERT INTO maintenance (id, title, description, user_id, strategy, cron, duration, timezone, start_date,
                                  start_time, end_time, weekdays, days_of_month)
         VALUES (4, 'lists', '', 1, 'recurring-weekday', '0 10 1 1 *', 3600, 'UTC', '2999-01-01 00:00:00',
                 '10:00', '11:00', 'not json', '{}'),
                (5, 'zone', '', 1, 'recurring-weekday', '0 10 * * *', 3600, 'Mars/Base', '2999-01-01 00:00:00',
                 '10:00', '11:00', '[]', '[]')`
    );
    await server.during(async () => {
        await restart();
        const client = await server.connect();
        await client.login();
        const [list] = await client.next(0, "maintenanceList");
        expect(list).toMatchObject({
            1: badPattern("not a pattern"),
            2: badPattern(""),
            // The zone of the server stands in for an unknown one.
            3: { status: "under-maintenance", ...unknownZone },
            4: {
                status: "scheduled",
                weekdays: [],
                daysOfMonth: [],
                timeslotList: [{ startDate: "2999-01-01T10:00:00.000Z", endDate: "2999-01-01T11:00:00.000Z" }],
            },
            5: {
                status: "scheduled",
                ...unknownZone,
                timeslotList: [{ startDate: "2999-01-01T01:00:00.000Z", endDate: "2999-01-01T02:00:00.000Z" }],
            },
        });
        const failures = Object.values(record(list)).map((maintenance) => "startError" in record(maintenance));
        expect(failures).toEqual([true, true, false, false, false]);
        expect(await client.request("getMaintenance", 1)).toMatchObject({
            ok: true,
            maintenance: badPattern("not a pattern"),
        });
    });
});

test.concurrent("a recurring maintenance without times and pattern", async () => {
    const { server, restart } = await startWith(
        "INSERT INTO maintenance (title, description, user_id, strategy) VALUES ('t', '', 1, 'recurring-interval')"
    );
    await server.during(async () => {
        // Bug #426: the server does not start.
        expect(await restart().catch(String)).toContain("The server exited with 1");
        expect(server.output()).toMatch(/\[cause\]: TypeError:[^\n]*start_time/);
    });
});

test.concurrent("a monitor with text that is not JSON", async () => {
    const columns = [
        "accepted_statuscodes_json",
        "conditions",
        "kafka_producer_brokers",
        "kafka_producer_sasl_options",
        "rabbitmq_nodes",
    ];
    const { server, restart } = await startWith(
        "INSERT INTO monitor (id, name, user_id, active) VALUES (1, 'odd', 1, 0)"
    );
    await server.during(async () => {
        await restart();
        const client = await server.connect();
        await client.login();
        const refused = { ok: false, msg: expect.stringContaining("JSON Parse error") };
        for (const column of columns) {
            const database = new Database(server.databasePath, { strict: true });
            database.run(`UPDATE monitor SET ${columns.map((name) => `${name} = '[]'`).join()}`);
            const valid = await client.request("getMonitorList");
            database.run(`UPDATE monitor SET ${column} = 'not json'`);
            database.close();
            // Bug #425: no monitor can be listed, and nobody can log in.
            expect([column, valid, await client.request("getMonitorList")]).toEqual([column, { ok: true }, refused]);
            expect(await client.request("getMonitor", 1)).toEqual(refused);
            const visitor = await server.connect();
            const login = await visitor.request("login", credentials).catch(String);
            expect(login).toContain("JSON Parse error");
        }
    });
});
