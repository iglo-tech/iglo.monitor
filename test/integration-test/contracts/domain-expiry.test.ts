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
    const alerts: Array<unknown> = [];
    server.outbound.respond = ({ url, body }) => {
        if (url === "https://data.iana.org/rdap/dns.json") {
            return Response.json({ services: [[["com"], ["https://rdap.test/"]]] });
        }
        if (url === `https://rdap.test/domain/${domain}`) {
            lookups++;
            return Response.json({ events: [{ eventAction: "expiration", eventDate }] });
        }
        if (url === "http://hook.test/due") {
            const { msg } = record(JSON.parse(body));
            if (string(msg).startsWith("Domain name")) {
                alerts.push(msg);
            }
        }
        return new Response("ok");
    };
    const webhook = {
        name: "Due",
        type: "webhook",
        httpMethod: "post",
        webhookContentType: "json",
        webhookURL: "http://hook.test/due",
    };
    const notification = record(await client.request("addNotification", webhook, null));
    const reply = record(
        await client.request(
            "add",
            monitorPayload({
                interval: 3600,
                type: "http",
                url: `http://${domain}/`,
                domainExpiryNotification: true,
                notificationIDList: { [number(notification.id)]: true },
            })
        )
    );
    const id = number(reply.monitorID);
    const beatCount = () => server.query("SELECT id FROM heartbeat WHERE monitor_id = ?", id).length;
    const first = `Domain name ${domain} will expire in 5 days`;
    const recorded = () => server.row("SELECT last_expiry_notification_sent AS days FROM domain_expiry")?.days;
    await until(() => recorded() === 7, "the first alert was not recorded");

    const before = beatCount();
    await server.restart();
    await until(() => beatCount() > before, "no beat after the restart");
    expect([lookups, alerts]).toEqual([1, [first]]);

    eventDate = daysAhead(10);
    await server.restart(() => {
        const database = new Database(server.databasePath);
        database.run("UPDATE domain_expiry SET last_check = '2026-01-01 00:00:00.000' WHERE domain = ?", [domain]);
        database.close();
    });
    await until(() => alerts.length > 1, "the alert after the renewal did not arrive");
    expect([lookups, alerts]).toEqual([2, [first, `Domain name ${domain} will expire in 10 days`]]);
});
