import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { number, record } from "@/../test/integration-test/contracts/harness";
import type { Fields } from "@/../test/integration-test/contracts/harness";
import { connect, ctx, maintenance, registerCleanup, startApp, stopApp, userID, waitFor } from "./harness";

registerCleanup();

describe("maintenance ownership boundaries", () => {
    test("starts and expires a single window across restart at its real boundaries", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-maintenance-"));
        let port = await startApp();
        let owner = await connect(port);
        expect((await owner.request("setup", "owner", "owner-password")).ok).toBe(true);
        expect((await owner.request("login", { username: "owner", password: "owner-password", token: "" })).ok).toBe(
            true
        );
        const now = Date.now();
        const created = await owner.request(
            "addMaintenance",
            {
                ...maintenance(),
                title: "Short single",
                strategy: "single",
                dateRange: [new Date(now + 2000).toISOString(), new Date(now + 10_000).toISOString()],
            },
            { monitors: [] }
        );
        expect(created.ok).toBe(true);
        await waitFor(async () => {
            const result = await owner.request("getMaintenance", created.maintenanceID);
            return record(result.maintenance).status === "under-maintenance";
        });

        await stopApp();
        port = await startApp();
        owner = await connect(port);
        expect((await owner.request("login", { username: "owner", password: "owner-password", token: "" })).ok).toBe(
            true
        );
        expect(record((await owner.request("getMaintenance", created.maintenanceID)).maintenance).status).toBe(
            "under-maintenance"
        );

        await waitFor(async () => {
            const result = await owner.request("getMaintenance", created.maintenanceID);
            return record(result.maintenance).status === "ended";
        }, 15_000);
    }, 120_000);

    test("suppresses real monitor notifications during maintenance", async () => {
        const webhookRequests: Array<Fields> = [];
        ctx.sink = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            async fetch(request) {
                webhookRequests.push(record(await request.json()));
                return new Response("ok");
            },
        });
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-maintenance-"));
        let port = await startApp();
        const bootstrap = await connect(port);
        expect((await bootstrap.request("setup", "owner", "owner-password")).ok).toBe(true);
        await stopApp();

        const db = new Database(path.join(ctx.dataDir, "kuma.db"));
        const ownerID = userID(db, "owner");
        const monitorID = Number(
            db
                .query(
                    "INSERT INTO monitor (name, active, user_id, interval, type, manual_status, kafka_producer_brokers, kafka_producer_sasl_options, rabbitmq_nodes, conditions) VALUES (?, 0, ?, 1, 'manual', 0, '[]', '{}', '[]', '[]')"
                )
                .run("Maintenance heartbeat", ownerID).lastInsertRowid
        );
        const notificationID = Number(
            db.query("INSERT INTO notification (name, active, user_id, is_default, config) VALUES (?, 1, ?, 0, ?)").run(
                "Local webhook",
                ownerID,
                JSON.stringify({
                    name: "webhook",
                    type: "webhook",
                    webhookURL: `http://127.0.0.1:${ctx.sink.port}`,
                    httpMethod: "POST",
                    webhookContentType: "json",
                })
            ).lastInsertRowid
        );
        db.query("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (?, ?)").run(
            monitorID,
            notificationID
        );

        db.close();

        port = await startApp();
        const owner = await connect(port);
        expect((await owner.request("login", { username: "owner", password: "owner-password", token: "" })).ok).toBe(
            true
        );
        const created = await owner.request(
            "addMaintenance",
            { ...maintenance(), title: "Runtime window" },
            {
                monitors: [{ id: monitorID }],
            }
        );
        expect(created.ok).toBe(true);
        expect((await owner.request("resumeMonitor", monitorID)).ok).toBe(true);

        const latestHeartbeat = () => {
            const heartbeatDB = new Database(path.join(ctx.dataDir, "kuma.db"), { readonly: true });
            const heartbeat = heartbeatDB
                .query<{ id: number; status: number }, [number]>(
                    "SELECT id, status FROM heartbeat WHERE monitor_id = ? ORDER BY id DESC LIMIT 1"
                )
                .get(monitorID);
            heartbeatDB.close();
            return heartbeat;
        };
        const maintenanceBeat = await waitFor(() => {
            const heartbeat = latestHeartbeat();
            return heartbeat?.status === 3 ? heartbeat : null;
        });
        expect(webhookRequests).toHaveLength(0);

        expect((await owner.request("pauseMaintenance", created.maintenanceID)).ok).toBe(true);
        const downBeat = await waitFor(() => {
            const heartbeat = latestHeartbeat();
            return heartbeat && heartbeat.id > maintenanceBeat.id && heartbeat.status === 0 ? heartbeat : null;
        });
        await waitFor(() => webhookRequests.length === 1);
        expect(record(webhookRequests[0].heartbeat).status).toBe(0);

        expect((await owner.request("resumeMaintenance", created.maintenanceID)).ok).toBe(true);
        const resumedBeat = await waitFor(() => {
            const heartbeat = latestHeartbeat();
            return heartbeat && heartbeat.id > downBeat.id && heartbeat.status === 3 ? heartbeat : null;
        });
        await Bun.sleep(1200);
        expect(webhookRequests).toHaveLength(1);

        expect((await owner.request("deleteMaintenance", created.maintenanceID)).ok).toBe(true);
        await waitFor(() => {
            const heartbeat = latestHeartbeat();
            return heartbeat && heartbeat.id > resumedBeat.id && heartbeat.status === 0;
        });
        await waitFor(() => webhookRequests.length === 2);
        const cleanupDB = new Database(path.join(ctx.dataDir, "kuma.db"), { readonly: true });
        expect(
            cleanupDB.query("SELECT COUNT(*) AS count FROM maintenance WHERE id = ?").get(number(created.maintenanceID))
        ).toEqual({
            count: 0,
        });
        expect(
            cleanupDB
                .query("SELECT COUNT(*) AS count FROM monitor_maintenance WHERE maintenance_id = ?")
                .get(number(created.maintenanceID))
        ).toEqual({ count: 0 });
        cleanupDB.close();
    }, 120_000);
});
