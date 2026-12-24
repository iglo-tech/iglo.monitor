import { expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ContractServer, number, record, until } from "./harness";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

test.each([
    { name: "a usual monitor", upsideDown: false, answer: 200 },
    { name: "an upside-down monitor", upsideDown: true, answer: 503 },
])("$name that cannot be checked alerts once, counts as down, and is up only after a check", async (values) => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        server.outbound.respond = ({ url }) =>
            new Response("", { status: url.includes("monitored.test") ? values.answer : 200 });
        const hook = { name: "Hook", type: "webhook", webhookURL: "http://hook.test/", webhookContentType: "json" };
        const notification = number(record(await client.request("addNotification", hook, null)).id);
        const reply = await client.request(
            "add",
            monitorPayload({
                type: "http",
                url: "http://monitored.test/",
                interval: 1,
                upsideDown: values.upsideDown,
                notificationIDList: { [notification]: true },
            })
        );
        const id = number(record(reply).monitorID);
        const beats = () =>
            server.query("SELECT status, important FROM heartbeat WHERE monitor_id = ? ORDER BY id", id);
        const statuses = () => beats().map(({ status }) => status);
        const requestsTo = (host: string) => server.outbound.requests.filter(({ url }) => url.includes(host));
        await until(() => beats().length >= 2, "the monitor is not checked");
        expect(new Set(statuses())).toEqual(new Set([1]));

        const damage = () => {
            const database = new Database(server.databasePath, { strict: true });
            database.run("UPDATE monitor SET accepted_statuscodes_json = 'not json'");
            database.run("DELETE FROM heartbeat WHERE id < (SELECT MAX(id) FROM heartbeat)");
            database.close();
        };
        await server.restart(damage);
        server.outbound.requests.length = 0;
        await until(() => beats().length >= 5, "the damaged monitor has too few heartbeats");
        await server.restart();
        const count = beats().length;
        await until(() => beats().length >= count + 2, "no heartbeats after the restart");
        expect(
            statuses()
                .slice(1)
                .every((status) => status === 0)
        ).toBe(true);
        expect(requestsTo("monitored.test")).toEqual([]);
        expect(requestsTo("hook.test")).toHaveLength(1);

        const reader = await server.connect();
        await reader.login();
        const [, , uptime] = await reader.next(0, "uptime", ([, period]) => period === 24);
        expect(number(uptime)).toBeLessThan(0.6);

        const { monitor } = record(await reader.request("getMonitor", id));
        const repaired = { ...record(monitor), accepted_statuscodes: ["200-299"] };
        expect(await reader.request("editMonitor", repaired)).toMatchObject({ ok: true });
        await until(() => statuses().at(-1) === 1, "the repaired monitor is not up");
        await until(() => requestsTo("hook.test").length === 2, "the repair sends no alert");
        expect(requestsTo("monitored.test").length).toBeGreaterThan(0);
        const sent = requestsTo("hook.test").map(({ body }) => record(record(JSON.parse(body)).heartbeat).status);
        expect(sent).toEqual([0, 1]);
    });
});
