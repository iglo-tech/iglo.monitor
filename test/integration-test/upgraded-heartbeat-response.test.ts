import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { applySqlFile } from "@/db/schema/sql-utils";
import { ctx, projectRoot, registerCleanup, startApp, withTimeout } from "./auth-security/harness";

registerCleanup();

test("a failed HTTP check on an Uptime Kuma 2.0 database stores its response and sends the alert", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-kuma-2.0-"));
    Object.assign(ctx, { dataDir });
    const dbPath = path.join(dataDir, "kuma.db");
    const alerted = Promise.withResolvers<{ heartbeat: { status: number } }>();
    const target = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => new Response("synthetic failure", { status: 500 }),
    });
    const webhook = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
            alerted.resolve(await request.json());
            return new Response("ok");
        },
    });

    try {
        const db = new Database(dbPath, { create: true, strict: true });
        db.run("PRAGMA synchronous = OFF");
        const schema = "test/backend-test/fixtures/upstream-kuma-schemas/2.0.sql";
        applySqlFile(db, fs.readFileSync(path.join(projectRoot, schema), "utf8"));
        db.run("INSERT INTO user (id, username, password) VALUES (1, 'synthetic', 'unused')");
        db.run("INSERT INTO monitor (id, name, user_id, interval, url, type) VALUES (1, 'failing', 1, 60, ?, 'http')", [
            `http://127.0.0.1:${target.port}`,
        ]);
        db.run("INSERT INTO notification (id, name, user_id, config) VALUES (1, 'hook', 1, ?)", [
            JSON.stringify({
                type: "webhook",
                webhookURL: `http://127.0.0.1:${webhook.port}`,
                webhookContentType: "json",
            }),
        ]);
        db.run("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (1, 1)");
        db.close();

        await startApp();
        expect((await withTimeout(alerted.promise, 15_000, "The alert was not sent")).heartbeat.status).toBe(0);

        const upgraded = new Database(dbPath, { readonly: true });
        const heartbeats = upgraded.query("SELECT status, response FROM heartbeat").all() as Array<{
            status: number;
            response: string;
        }>;
        upgraded.close();
        expect(heartbeats.map(({ status }) => status)).toEqual([0]);
        const response = brotliDecompressSync(Buffer.from(heartbeats[0].response, "base64")).toString();
        expect(response).toBe("synthetic failure");
    } finally {
        target.stop(true);
        webhook.stop(true);
    }
}, 60_000);
