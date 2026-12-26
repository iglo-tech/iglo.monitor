import { expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ContractServer, number, record, until } from "./harness";
import type { Fields } from "./harness";
import { manualMaintenance, monitorPayload } from "./payloads";

/** Values that nobody can read, left in `kuma.db` by an import or another program. */

setDefaultTimeout(60_000);

function write(server: ContractServer, ...statements: Array<string>) {
    const database = new Database(server.databasePath, { strict: true });
    for (const statement of statements) {
        database.run(statement);
    }
    database.close();
}

test.concurrent("an unreadable setting stops only its own monitor, until it is replaced", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    const add = async (values: Fields) =>
        number(record(await client.request("add", monitorPayload({ interval: 3600, ...values }))).monitorID);
    await server.during(async () => {
        const manual = { type: "manual", manual_status: 1 };
        const values: Array<[string, string, Fields]> = [
            ["accepted_statuscodes_json", "accepted_statuscodes", { type: "http", upsideDown: true }],
            ["conditions", "conditions", { type: "dns", hostname: "monitored.test", dns_resolve_type: "A" }],
            ["kafka_producer_brokers", "kafkaProducerBrokers", { type: "kafka-producer" }],
            ["kafka_producer_sasl_options", "kafkaProducerSaslOptions", { type: "kafka-producer" }],
            ["rabbitmq_nodes", "rabbitmqNodes", { type: "rabbitmq" }],
            ["conditions", "conditions", manual],
        ];
        const ids: Array<number> = [];
        for (const [, , fields] of values) {
            ids.push(await add({ ...fields, active: false }));
        }
        const usual = await add(manual);
        await server.restart(() => {
            write(server, "DELETE FROM heartbeat", "UPDATE monitor SET active = 1");
            for (const [index, [column]] of values.entries()) {
                write(server, `UPDATE monitor SET ${column} = 'not json' WHERE id = ${ids[index]}`);
            }
            server.outbound.requests.length = 0;
        });

        const reader = await server.connect();
        await reader.login();
        const [list] = await reader.next(0, "monitorList");
        for (const [index, [, name]] of values.entries()) {
            const listed = record(record(list)[ids[index] ?? 0]);
            expect([name, listed[name], listed.unreadableSettings]).toEqual([name, null, [name]]);
        }
        expect(record(record(list)[usual])).not.toHaveProperty("unreadableSettings");

        // A manual monitor has no use for conditions, so it is checked as usual.
        const beats = () => server.query("SELECT monitor_id, status, msg FROM heartbeat ORDER BY monitor_id");
        await until(() => beats().length === ids.length + 1, "a monitor has no heartbeat");
        const down = (index: number, setting: string) => ({
            monitor_id: ids[index],
            status: 0,
            msg: `Not checked: the stored ${setting} cannot be read. Edit the monitor.`,
        });
        expect(beats()).toMatchObject([
            down(0, "accepted status codes"),
            down(1, "conditions"),
            down(2, "Kafka brokers"),
            down(3, "Kafka SASL options"),
            down(4, "RabbitMQ nodes"),
            { status: 1 },
            { status: 1 },
        ]);
        expect(server.outbound.requests.filter(({ url }) => url.includes("monitored.test"))).toEqual([]);

        const [first] = ids;
        const stored = () => server.query("SELECT * FROM monitor WHERE id = ?", number(first));
        const before = stored();
        const { monitor } = record(await reader.request("getMonitor", first));
        const refusal = {
            ok: false,
            msg: "The stored accepted status codes cannot be read. Edit the monitor and set them again.",
        };
        expect(await reader.request("editMonitor", { ...record(monitor), name: "Moved" })).toEqual(refusal);
        expect(stored()).toEqual(before);

        // Left out, the setting stays as it is, and so does the reason why the monitor is not checked.
        const [row] = before;
        const count = beats().length;
        expect(await reader.request("editMonitor", { id: first, name: "Moved" })).toMatchObject({ ok: true });
        expect(stored()).toEqual([{ ...row, name: "Moved" }]);
        const renamed = () => server.query("SELECT status, msg FROM heartbeat WHERE monitor_id = ?", number(first));
        await until(() => beats().length > count, "the renamed monitor has no new heartbeat");
        expect(renamed().map(({ msg }) => msg)).toEqual([down(0, "accepted status codes").msg, renamed()[0]?.msg]);
        const repaired = { ...record(monitor), accepted_statuscodes: ["200-299"], active: false };
        expect(await reader.request("editMonitor", repaired)).toMatchObject({ ok: true });
        expect(record(await reader.request("getMonitor", first)).monitor).not.toHaveProperty("unreadableSettings");
        expect(await reader.request("deleteMonitor", ids[1], false)).toMatchObject({ ok: true });
    });
});

const shapes = new Map([
    ["conditions", "a list of conditions"],
    ["kafkaProducerSaslOptions", "an object"],
]);
const refused = (name: string) => ({ ok: false, msg: `${name} must be ${shapes.get(name) ?? "a list"}` });

test.concurrent("a setting that nobody could read is refused under every name", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const id = number(record(await client.request("add", monitorPayload({ active: false }))).monitorID);
        const { monitor } = record(await client.request("getMonitor", id));
        const lists = ["accepted_statuscodes", "conditions", "kafkaProducerBrokers", "rabbitmqNodes"];
        const stored = server.query("SELECT * FROM monitor");
        for (const name of [...lists, "kafkaProducerSaslOptions"]) {
            const values = { [name]: "text" };
            expect(await client.request("add", monitorPayload(values))).toEqual(refused(name));
            expect(await client.request("editMonitor", { ...record(monitor), ...values })).toEqual(refused(name));
        }
        for (const [name, column] of [
            ["kafkaProducerBrokers", "kafka_producer_brokers"],
            ["kafkaProducerSaslOptions", "kafka_producer_sasl_options"],
            ["rabbitmqNodes", "rabbitmq_nodes"],
        ] as const) {
            const { [name]: _, ...others } = monitorPayload();
            for (const text of ['"text"', "not json"]) {
                expect(await client.request("add", { ...others, [column]: text })).toEqual({
                    ok: false,
                    msg: `${column} is not accepted, send ${name} instead`,
                });
            }
        }
        expect(server.query("SELECT * FROM monitor")).toEqual(stored);

        for (const [name, column] of [
            ["accepted_statuscodes", "accepted_statuscodes_json"],
            ["conditions", "conditions"],
            ["kafkaProducerBrokers", "kafka_producer_brokers"],
            ["kafkaProducerSaslOptions", "kafka_producer_sasl_options"],
            ["rabbitmqNodes", "rabbitmq_nodes"],
        ] as const) {
            write(server, `UPDATE monitor SET ${column} = '"text"'`);
            const edit = { ...record(monitor), name: "Renamed", [name]: "text" };
            expect(await client.request("editMonitor", edit)).toEqual(refused(name));
            expect(await client.request("editMonitor", record(monitor))).toMatchObject({ ok: true });
        }
        write(server, "UPDATE monitor SET kafka_producer_brokers = '[ 200 ]', rabbitmq_nodes = '[ 200 ]'");
        const { monitor: old } = record(await client.request("getMonitor", id));
        expect(await client.request("editMonitor", { ...record(old), name: "Renamed" })).toMatchObject({ ok: true });
        expect(server.query("SELECT name, kafka_producer_brokers, rabbitmq_nodes FROM monitor")).toEqual([
            { name: "Renamed", kafka_producer_brokers: "[200]", rabbitmq_nodes: "[200]" },
        ]);
    });
});

test.concurrent("a maintenance with an unknown strategy does not run, even with a usable pattern", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const maintenance = { ...manualMaintenance, strategy: "cron", cron: "* * * * *", durationMinutes: 60 };
        const reply = record(await client.request("addMaintenance", maintenance, { monitors: [] }));
        const id = number(reply.maintenanceID);
        await server.restart(() =>
            write(server, "UPDATE maintenance SET strategy = 'someday', start_time = '10:00', end_time = 'later'")
        );
        const reader = await server.connect();
        await reader.login();
        const [list] = await reader.next(0, "maintenanceList");
        const broken = { status: "unknown", startError: "Invalid strategy", timeslotList: [] };
        expect(list).toMatchObject({ [id]: { strategy: "someday", ...broken } });

        const { maintenance: stored } = record(await reader.request("getMaintenance", id));
        expect(stored).toMatchObject({ timeRange: [{ hours: 10, minutes: 0 }, null] });
        const edit = { ...record(stored), title: "Renamed" };
        expect(await reader.request("editMaintenance", edit, { monitors: [] })).toEqual({
            ok: false,
            msg: "Invalid strategy",
        });
    });
});

test.concurrent("unreadable additional statistics do not stop the login", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const reply = await client.request("add", monitorPayload({ type: "push", pushToken: "token", interval: 3600 }));
        const id = number(record(reply).monitorID);
        await fetch(`${server.url}/api/push/token?ping=25`);
        await server.restart(() =>
            write(
                server,
                ...["minutely", "hourly", "daily"].map((name) => `UPDATE stat_${name} SET extras = 'not json'`)
            )
        );
        const reader = await server.connect();
        await reader.login();
        expect(await reader.next(0, "avgPing")).toEqual([String(id), 25]);
        expect(await reader.next(0, "uptime", ([, period]) => period === 24)).toEqual([String(id), 24, 1]);
    });
});

test.concurrent("a recurring maintenance without readable times does not run, until it is edited", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const strategies: Array<Fields> = [
            { strategy: "recurring-interval" },
            { strategy: "recurring-weekday", weekdays: [1] },
            { strategy: "recurring-day-of-month", daysOfMonth: [1] },
        ];
        const ids: Array<number> = [];
        for (const values of [...strategies, ...strategies, { strategy: "manual" }]) {
            const maintenance = { ...manualMaintenance, ...values };
            const reply = await client.request("addMaintenance", maintenance, { monitors: [] });
            ids.push(number(record(reply).maintenanceID));
        }
        await server.restart(() =>
            write(
                server,
                `UPDATE maintenance SET start_time = NULL, end_time = NULL, cron = NULL WHERE id <= ${ids[2]}`,
                `UPDATE maintenance SET end_time = 'not a time' WHERE id > ${ids[2]}`
            )
        );
        const reader = await server.connect();
        await reader.login();
        const [list] = await reader.next(0, "maintenanceList");
        const listed = ids.map((id) => record(record(list)[id]));
        const broken = { status: "unknown", startError: "Invalid maintenance time", timeslotList: [] };
        const none = { ...broken, timeRange: [null, null] };
        const half = { ...broken, timeRange: [{ hours: 10, minutes: 0 }, null] };
        const running = { status: "under-maintenance", timeRange: [expect.any(Object), { hours: 0, minutes: 0 }] };
        expect(listed).toMatchObject([none, none, none, half, half, half, running]);

        const [first] = listed;
        const relations = { monitors: [] };
        const refused = { ok: false, msg: "Invalid maintenance time" };
        expect(await reader.request("editMaintenance", first, relations)).toEqual(refused);
        // A start in the future, because the window is open at some hours of the day.
        const dateRange = ["2999-01-01 00:00:00", null];
        const repaired = { ...first, timeRange: manualMaintenance.timeRange, dateRange };
        expect(await reader.request("editMaintenance", repaired, relations)).toMatchObject({ ok: true });
        const { maintenance } = record(await reader.request("getMaintenance", ids[0]));
        expect(maintenance).toMatchObject({ status: "scheduled" });
        expect(await reader.request("deleteMaintenance", ids[1])).toMatchObject({ ok: true });
    });
});

test.concurrent("conditions with too many nested groups stop only their own monitor", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    const add = async (values: Fields) =>
        number(record(await client.request("add", monitorPayload({ interval: 3600, ...values }))).monitorID);
    await server.during(async () => {
        const deep = await add({ type: "dns", hostname: "monitored.test", dns_resolve_type: "A", active: false });
        const usual = await add({ type: "manual", manual_status: 1 });
        const levels = 100_000;
        const conditions = `${'[{"type":"group","children":'.repeat(levels)}[]${"}]".repeat(levels)}`;
        await server.restart(() => {
            write(
                server,
                "DELETE FROM heartbeat",
                `UPDATE monitor SET active = 1, conditions = '${conditions}' WHERE id = ${deep}`
            );
        });

        const reader = await server.connect();
        await reader.login();
        const [list] = await reader.next(0, "monitorList");
        expect(record(record(list)[deep])).toMatchObject({ conditions: null, unreadableSettings: ["conditions"] });
        expect(record(record(list)[usual])).toMatchObject({ conditions: [] });
        const beats = () => server.query("SELECT monitor_id, status, msg FROM heartbeat ORDER BY monitor_id");
        await until(() => beats().length === 2, "a monitor has no heartbeat");
        expect(beats()).toMatchObject([
            {
                monitor_id: deep,
                status: 0,
                msg: "Not checked: the stored conditions cannot be read. Edit the monitor.",
            },
            { monitor_id: usual, status: 1 },
        ]);
    });
});
