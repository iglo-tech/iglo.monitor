// @ts-nocheck

import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectRealtime, ctx, registerCleanup, startApp, stopApp, withTimeout } from "./auth-security/harness";

registerCleanup();

test("a monitor with NULL JSON columns does not block login or its own notifications", async () => {
    ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-null-json-"));
    const credentials = { username: "admin", password: "null-json-password", token: "" };
    const setupSocket = await connectRealtime(await startApp());
    expect((await setupSocket.request("setup", credentials.username, credentials.password)).ok).toBe(true);
    await stopApp();

    const notified = Promise.withResolvers();
    const webhook = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
            notified.resolve(await request.json());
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
        const userID = db.query("SELECT id FROM user").get().id;
        const monitorID = db
            .query(
                `INSERT INTO monitor (name, active, user_id, interval, url, type, timeout, rabbitmq_nodes)
                VALUES ('sparse', 1, ?, 60, ?, 'http', 5, 'null') RETURNING id`
            )
            .get(userID, `http://127.0.0.1:${target.port}`).id;
        const notificationID = db
            .query("INSERT INTO notification (name, active, user_id, config) VALUES ('hook', 1, ?, ?) RETURNING id")
            .get(
                userID,
                JSON.stringify({
                    type: "webhook",
                    webhookURL: `http://127.0.0.1:${webhook.port}`,
                    webhookContentType: "json",
                })
            ).id;
        db.query("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (?, ?)").run(
            monitorID,
            notificationID
        );
        db.close();

        const client = await connectRealtime(await startApp());
        const monitorList = new Promise((resolve) => {
            client.socket.addEventListener("message", (event) => {
                const message = JSON.parse(String(event.data));
                if (message.event === "monitorList") {
                    resolve(message.args[0]);
                }
            });
        });

        expect((await client.request("login", credentials)).ok).toBe(true);
        const monitors = await withTimeout(monitorList, 5_000, "monitorList was not sent");
        expect(monitors[monitorID]).toMatchObject({
            kafkaProducerBrokers: [],
            kafkaProducerSaslOptions: { mechanism: "None" },
            rabbitmqNodes: [],
            conditions: [],
        });

        const payload = await withTimeout(notified.promise, 15_000, "DOWN notification was not sent");
        expect(payload.monitor.name).toBe("sparse");
        expect(payload.heartbeat.status).toBe(0);
    } finally {
        target.stop(true);
        webhook.stop(true);
    }
}, 60_000);
