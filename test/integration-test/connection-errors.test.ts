import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createDataDirectory, startServer } from "@/../test/integration-test/server-process";

const addresses = ["postgres", "redis", "mongodb"].flatMap((type) =>
    ["#", "/", "?"].map((sign) => ({ type, address: `${type}://shop:Walrus@Quokka99.invalid${sign}x4@127.0.0.1:1/0` }))
);

test("no part of a password is in the heartbeat, the notification or the log of a database monitor", async () => {
    const { directory, databasePath } = createDataDirectory();
    const alerts: Array<string> = [];
    const allArrived = Promise.withResolvers<void>();
    using webhook = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
            alerts.push(await request.text());
            if (alerts.length === addresses.length) {
                allArrived.resolve();
            }
            return new Response("ok");
        },
    });

    const database = new Database(databasePath);
    database.run("INSERT INTO user (id, username, password) VALUES (1, 'synthetic', 'unused')");
    database.run("INSERT INTO notification (id, name, user_id, config) VALUES (1, 'hook', 1, ?)", [
        JSON.stringify({ type: "webhook", webhookURL: String(webhook.url), webhookContentType: "json" }),
    ]);
    for (const [index, { type, address }] of addresses.entries()) {
        database.run(
            `INSERT INTO monitor (id, name, user_id, active, interval, timeout, type, database_connection_string,
                 kafka_producer_brokers, kafka_producer_sasl_options, rabbitmq_nodes)
             VALUES (?, 'failing', 1, 1, 60, 3, ?, ?, '[]', '{}', '[]')`,
            [index + 1, type, address]
        );
        database.run("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (?, 1)", [index + 1]);
    }
    database.close();

    await using server = startServer(directory, { env: { NODE_ENV: "development" } });
    await server.listening();
    await allArrived.promise;
    const lines = () => server.output.text.match(/Failing: [^\n]*\n/g) ?? [];
    const deadline = Date.now() + 15_000;
    while (lines().length < addresses.length && Date.now() < deadline) {
        await Bun.sleep(20);
    }

    const stored = new Database(databasePath, { readonly: true });
    const heartbeats = stored.query<{ status: number; msg: string }, []>("SELECT status, msg FROM heartbeat").all();
    stored.close();
    expect(heartbeats).toHaveLength(addresses.length);
    expect(lines()).toHaveLength(addresses.length);
    for (const { status, msg } of heartbeats) {
        expect(status).toBe(0);
        expect(msg).not.toBe("");
        expect(server.output.text).toContain(`Failing: ${msg}`);
    }
    for (const text of [...heartbeats.map(({ msg }) => msg), ...alerts, server.output.text]) {
        expect(text).not.toMatch(/Walrus|Quokka99/i);
    }
}, 60_000);
