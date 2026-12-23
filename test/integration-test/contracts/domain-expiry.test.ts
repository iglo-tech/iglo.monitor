import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ContractServer, number, record, string, until } from "./harness";
import type { Client } from "./harness";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
});

afterAll(() => server?.dispose());

const daysAhead = (days: number) => new Date(Date.now() + (days + 0.5) * 86_400_000).toISOString();

test("a domain close to expiry is looked up once a day and alerts once, also after a restart", async () => {
    const domain = "due.com";
    let eventDate = daysAhead(5);
    let lookups = 0;
    const alerts: Array<string> = [];
    server.outbound.respond = ({ url, body }) => {
        if (url === "https://data.iana.org/rdap/dns.json") {
            return Response.json({ services: [[["com"], ["https://rdap.test/"]]] });
        }
        if (url === `https://rdap.test/domain/${domain}`) {
            lookups++;
            return Response.json({ events: [{ eventAction: "expiration", eventDate }] });
        }
        if (url.startsWith("http://hook.test/")) {
            const msg = string(record(JSON.parse(body)).msg);
            if (msg.startsWith("Domain name")) {
                alerts.push(`${new URL(url).pathname} ${msg}`);
            }
        }
        return new Response("ok");
    };
    const addNotification = async (name: string) => {
        const config = {
            name,
            type: "webhook",
            httpMethod: "post",
            webhookContentType: "json",
            webhookURL: `http://hook.test/${name}`,
        };
        return number(record(await client.request("addNotification", config, null)).id);
    };
    const addMonitor = async (...notifications: Array<number>) => {
        const values = {
            interval: 3600,
            type: "http",
            url: `http://${domain}/`,
            domainExpiryNotification: true,
            notificationIDList: Object.fromEntries(notifications.map((id) => [id, true])),
        };
        return number(record(await client.request("add", monitorPayload(values))).monitorID);
    };
    const alert = (name: string, days: number) => `/${name} Domain name ${domain} will expire in ${days} days`;
    const recorded = () => server.query("SELECT type, days FROM notification_sent_history ORDER BY id");
    const isCheckedSince = (id: number, start: string) =>
        server.query("SELECT id FROM heartbeat WHERE monitor_id = ? AND time > ?", id, start).length > 0;

    const shared = await addNotification("shared");
    const original = await addMonitor(shared);
    await until(() => recorded().length === 1, "the first alert was not recorded");
    const later = await addNotification("later");
    const id = await addMonitor(shared, later);
    await until(() => recorded().length === 2, "the alert of the second notification was not recorded");
    const sent = [alert("shared", 5), alert("later", 5)];
    const marks = [
        { type: `domain:${domain}:${shared}`, days: 7 },
        { type: `domain:${domain}:${later}`, days: 7 },
    ];

    expect(await client.request("clearEvents", id)).toEqual({ ok: true });
    expect(await client.request("clearHeartbeats", id)).toEqual({ ok: true });
    expect(await client.request("clearStatistics")).toEqual({ ok: true });
    expect(await client.request("deleteMonitor", original, false)).toMatchObject({ ok: true });
    // The old server has stopped at this point, so a later beat is from the new one.
    let stopped = "";
    await server.restart(() => {
        stopped = new Date().toISOString().replace("T", " ").replace("Z", "");
    });
    await until(() => isCheckedSince(id, stopped), "no beat after the restart");
    expect([lookups, alerts, recorded()]).toEqual([1, sent, marks]);

    eventDate = daysAhead(10);
    await server.restart(() => {
        const database = new Database(server.databasePath);
        database.run("UPDATE domain_expiry SET last_check = '2026-01-01 00:00:00.000' WHERE domain = ?", [domain]);
        database.close();
    });
    await until(() => alerts.length > 3, "the alerts after the renewal did not arrive");
    expect([lookups, alerts.length]).toEqual([2, 4]);
    expect(alerts.slice(0, 2)).toEqual(sent);
    expect(new Set(alerts.slice(2))).toEqual(new Set([alert("shared", 10), alert("later", 10)]));
});
