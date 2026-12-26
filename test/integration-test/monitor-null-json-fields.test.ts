import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectRealtime, ctx, registerCleanup, startApp, stopApp, withTimeout } from "./auth-security/harness";
import { number, record } from "./contracts/harness";
import type { Fields } from "./contracts/harness";

registerCleanup();

const idOf = (row: unknown) => number(record(row).id);

test("a monitor with NULL JSON columns does not block login or its own notifications", async () => {
    ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-null-json-"));
    const credentials = { username: "admin", password: "null-json-password", token: "" };
    const setupSocket = await connectRealtime(await startApp());
    expect((await setupSocket.request("setup", credentials.username, credentials.password)).ok).toBe(true);
    await stopApp();

    const notified = Promise.withResolvers<Fields>();
    const webhook = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
            notified.resolve(record(await request.json()));
            return new Response("ok");
        },
    });

    const target = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => new Response("synthetic failure", { status: 500 }),
    });

    try {
        const db = new Database(path.join(ctx.dataDir, "kuma.db"));
        const userID = idOf(db.query("SELECT id FROM user").get());
        const monitorID = idOf(
            db
                .query(
                    `INSERT INTO monitor (name, active, user_id, interval, url, type, timeout, rabbitmq_nodes)
                VALUES ('sparse', 1, ?, 60, ?, 'http', 5, 'null') RETURNING id`
                )
                .get(userID, `http://127.0.0.1:${target.port}`)
        );
        const notificationID = idOf(
            db
                .query("INSERT INTO notification (name, active, user_id, config) VALUES ('hook', 1, ?, ?) RETURNING id")
                .get(
                    userID,
                    JSON.stringify({
                        type: "webhook",
                        webhookURL: `http://127.0.0.1:${webhook.port}`,
                        webhookContentType: "json",
                    })
                )
        );
        db.query("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (?, ?)").run(
            monitorID,
            notificationID
        );
        db.close();

        const client = await connectRealtime(await startApp());
        const monitorList = new Promise<Fields>((resolve) => {
            client.socket.addEventListener("message", (event) => {
                const message = record(JSON.parse(String(event.data)));
                if (message.event === "monitorList") {
                    resolve(record(Array.isArray(message.args) ? message.args[0] : undefined));
                }
            });
        });

        expect((await client.request("login", credentials)).ok).toBe(true);
        const monitors = await withTimeout(monitorList, 5000, "monitorList was not sent");
        expect(monitors[monitorID]).toMatchObject({
            kafkaProducerBrokers: [],
            kafkaProducerSaslOptions: { mechanism: "None" },
            rabbitmqNodes: [],
            conditions: [],
        });

        const payload = await withTimeout(notified.promise, 15_000, "DOWN notification was not sent");
        expect(record(payload.monitor).name).toBe("sparse");
        expect(record(payload.heartbeat).status).toBe(0);
    } finally {
        void target.stop(true);
        void webhook.stop(true);
    }
}, 60_000);
