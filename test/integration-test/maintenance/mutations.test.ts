// @ts-nocheck

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connect, ctx, maintenance, publicMaintenance, registerCleanup, startApp, stopApp } from "./harness";

registerCleanup();

describe("maintenance ownership boundaries", () => {
    test("commits each mutation once when a malformed legacy timezone is present", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-maintenance-"));
        let port = await startApp();
        const bootstrap = await connect(port);
        expect((await bootstrap.request("setup", "owner", "owner-password")).ok).toBe(true);
        await stopApp();

        const db = new Database(path.join(ctx.dataDir, "kuma.db"));
        const ownerID = db.query("SELECT id FROM user WHERE username = ?").get("owner").id;
        const statusPageID = Number(
            db
                .query("INSERT INTO status_page (slug, title, icon, theme) VALUES (?, ?, '', 'auto')")
                .run("legacy-timezone", "Legacy timezone").lastInsertRowid
        );
        const insertMaintenance = db.query(
            "INSERT INTO maintenance (title, description, user_id, active, strategy, weekdays, days_of_month, timezone) VALUES (?, '', ?, ?, 'manual', '[]', '[]', ?)"
        );
        const legacyID = Number(insertMaintenance.run("Malformed legacy", ownerID, 0, "Mars/Olympus").lastInsertRowid);
        const existingID = Number(insertMaintenance.run("Before edit", ownerID, 1, "UTC").lastInsertRowid);
        db.query("INSERT INTO maintenance_status_page (status_page_id, maintenance_id) VALUES (?, ?)").run(
            statusPageID,
            existingID
        );
        db.close();

        port = await startApp();
        const owner = await connect(port);
        expect((await owner.request("login", { username: "owner", password: "owner-password", token: "" })).ok).toBe(
            true
        );
        expect(await publicMaintenance(port, "legacy-timezone")).toEqual([
            expect.objectContaining({ id: existingID, title: "Before edit" }),
        ]);

        const editReplies = await owner.requestReplies(
            "editMaintenance",
            { ...maintenance(), id: existingID, title: "After edit" },
            { monitors: [], statusPages: [{ id: statusPageID }] }
        );
        const addReplies = await owner.requestReplies(
            "addMaintenance",
            { ...maintenance(), title: "Added once" },
            { monitors: [], statusPages: [{ id: statusPageID }] }
        );
        const stateDB = new Database(path.join(ctx.dataDir, "kuma.db"), { readonly: true });
        const addedID = stateDB.query("SELECT id FROM maintenance WHERE title = ?").get("Added once").id;
        stateDB.close();
        const pauseReplies = await owner.requestReplies("pauseMaintenance", addedID);
        const paused = (await owner.request("getMaintenance", addedID)).maintenance.active;
        const resumeReplies = await owner.requestReplies("resumeMaintenance", addedID);
        const resumed = (await owner.request("getMaintenance", addedID)).maintenance.active;
        const deleteReplies = await owner.requestReplies("deleteMaintenance", addedID);

        expect({ editReplies, addReplies, pauseReplies, resumeReplies, deleteReplies }).toEqual({
            editReplies: [{ ok: true, msg: "Saved.", msgi18n: true, maintenanceID: existingID }],
            addReplies: [{ ok: true, msg: "successAdded", msgi18n: true, maintenanceID: addedID }],
            pauseReplies: [{ ok: true, msg: "successPaused", msgi18n: true }],
            resumeReplies: [{ ok: true, msg: "successResumed", msgi18n: true }],
            deleteReplies: [{ ok: true, msg: "successDeleted", msgi18n: true }],
        });
        expect(paused).toBe(false);
        expect(resumed).toBe(true);
        expect((await owner.request("getMaintenance", existingID)).maintenance.title).toBe("After edit");
        expect(await publicMaintenance(port, "legacy-timezone")).toEqual([
            expect.objectContaining({ id: existingID, title: "After edit" }),
        ]);

        const listEvent = owner.nextEvent("maintenanceList");
        expect((await owner.request("getMaintenanceList")).ok).toBe(true);
        const listed = await listEvent;
        expect(listed).toMatchObject({
            [legacyID]: { id: legacyID, title: "Malformed legacy", timezoneOption: "Mars/Olympus" },
            [existingID]: { id: existingID, title: "After edit" },
        });
        expect(listed[addedID]).toBeUndefined();

        const resultDB = new Database(path.join(ctx.dataDir, "kuma.db"), { readonly: true });
        expect(resultDB.query("SELECT title FROM maintenance WHERE id = ?").get(existingID)).toEqual({
            title: "After edit",
        });
        expect(resultDB.query("SELECT COUNT(*) AS count FROM maintenance WHERE id = ?").get(addedID)).toEqual({
            count: 0,
        });
        resultDB.close();
        expect(await publicMaintenance(port, "legacy-timezone")).toEqual([
            expect.objectContaining({ id: existingID, title: "After edit" }),
        ]);
    }, 120_000);

    test("keeps schedules and every mutation scoped to their owner", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-maintenance-"));
        let port = await startApp();
        const bootstrap = await connect(port);
        expect((await bootstrap.request("setup", "owner", "owner-password")).ok).toBe(true);
        await stopApp();

        const db = new Database(path.join(ctx.dataDir, "kuma.db"));
        const ownerID = db.query("SELECT id FROM user WHERE username = ?").get("owner").id;
        db.query("INSERT INTO user (username, password, active) VALUES (?, ?, ?)").run(
            "other",
            await Bun.password.hash("other-password", { algorithm: "argon2id" }),
            1
        );
        db.query(
            "INSERT INTO monitor (name, active, user_id, interval, type, kafka_producer_brokers, kafka_producer_sasl_options, rabbitmq_nodes, conditions) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
        ).run("Owner monitor", 1, ownerID, 60, "manual", "[]", "{}", "[]", "[]");
        const monitorID = db.query("SELECT id FROM monitor WHERE user_id = ?").get(ownerID).id;
        db.close();

        port = await startApp();
        const owner = await connect(port);
        const other = await connect(port);
        const anonymous = await connect(port);
        expect((await owner.request("login", { username: "owner", password: "owner-password", token: "" })).ok).toBe(
            true
        );
        expect((await other.request("login", { username: "other", password: "other-password", token: "" })).ok).toBe(
            true
        );
        expect((await anonymous.request("getMaintenanceList")).ok).toBe(false);
        expect((await anonymous.request("addMaintenance", maintenance())).ok).toBe(false);
        const created = await owner.request("addMaintenance", maintenance());
        expect(created).toEqual({ ok: true, msg: "successAdded", msgi18n: true, maintenanceID: expect.any(Number) });
        const id = created.maintenanceID;
        expect((await owner.request("addMonitorMaintenance", id, [{ id: monitorID }])).ok).toBe(true);
        expect((await owner.request("addMonitorMaintenance", id, [{ id: monitorID }, { id: 999999 }])).ok).toBe(false);
        expect((await owner.request("getMonitorMaintenance", id)).monitors).toEqual([{ id: monitorID }]);

        for (const schedule of [
            { ...maintenance(), title: "Cron", strategy: "cron", cron: "0 10 * * *", durationMinutes: 15 },
            {
                ...maintenance(),
                title: "Interval",
                strategy: "recurring-interval",
                dateRange: ["2026-01-01T00:00", "2026-12-31T23:59"],
                timeRange: [
                    { hours: 10, minutes: 0 },
                    { hours: 10, minutes: 30 },
                ],
            },
            {
                ...maintenance(),
                title: "Weekday",
                strategy: "recurring-weekday",
                dateRange: ["2026-01-01T00:00", "2026-12-31T23:59"],
                timeRange: [
                    { hours: 10, minutes: 0 },
                    { hours: 10, minutes: 30 },
                ],
                weekdays: [1],
            },
            {
                ...maintenance(),
                title: "Day of month",
                strategy: "recurring-day-of-month",
                dateRange: ["2026-01-01T00:00", "2026-12-31T23:59"],
                timeRange: [
                    { hours: 10, minutes: 0 },
                    { hours: 10, minutes: 30 },
                ],
                daysOfMonth: [1, "lastDay1"],
            },
        ]) {
            expect(await owner.request("addMaintenance", schedule)).toMatchObject({ ok: true });
        }

        const list = other.nextEvent("maintenanceList");
        expect((await other.request("getMaintenanceList")).ok).toBe(true);
        expect(await list).toEqual({});
        for (const [event, args] of [
            ["getMaintenance", [id]],
            ["editMaintenance", [{ ...maintenance(), id, title: "Stolen" }]],
            ["getMonitorMaintenance", [id]],
            ["getMaintenanceStatusPage", [id]],
            ["addMonitorMaintenance", [id, []]],
            ["addMaintenanceStatusPage", [id, []]],
            ["pauseMaintenance", [id]],
            ["resumeMaintenance", [id]],
            ["deleteMaintenance", [id]],
        ]) {
            expect((await other.request(event, ...args)).ok).toBe(false);
        }

        expect((await owner.request("getMaintenance", id)).maintenance.title).toBe("Owner-only maintenance");
        expect((await owner.request("getMonitorMaintenance", id)).monitors).toEqual([{ id: monitorID }]);
    }, 120_000);

    test("saves schedule and monitor, group, and status-page relations atomically", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-maintenance-"));
        let port = await startApp();
        const bootstrap = await connect(port);
        expect((await bootstrap.request("setup", "owner", "owner-password")).ok).toBe(true);
        await stopApp();

        const db = new Database(path.join(ctx.dataDir, "kuma.db"));
        const ownerID = db.query("SELECT id FROM user WHERE username = ?").get("owner").id;
        db.query("INSERT INTO user (username, password, active) VALUES (?, ?, ?)").run(
            "other",
            await Bun.password.hash("other-password", { algorithm: "argon2id" }),
            1
        );
        const otherID = db.query("SELECT id FROM user WHERE username = ?").get("other").id;
        const insertMonitor = db.query(
            "INSERT INTO monitor (name, active, user_id, interval, type, kafka_producer_brokers, kafka_producer_sasl_options, rabbitmq_nodes, conditions) VALUES (?, 0, ?, 60, ?, '[]', '{}', '[]', '[]')"
        );
        const monitorID = Number(insertMonitor.run("Owner monitor", ownerID, "manual").lastInsertRowid);
        const groupID = Number(insertMonitor.run("Owner group", ownerID, "group").lastInsertRowid);
        const foreignMonitorID = Number(insertMonitor.run("Foreign monitor", otherID, "manual").lastInsertRowid);
        const insertPage = db.query("INSERT INTO status_page (slug, title, icon, theme) VALUES (?, ?, '', 'auto')");
        const pageID = Number(insertPage.run("maintenance-one", "Maintenance one").lastInsertRowid);
        const pageTwoID = Number(insertPage.run("maintenance-two", "Maintenance two").lastInsertRowid);
        db.close();

        port = await startApp();
        const owner = await connect(port);
        expect((await owner.request("login", { username: "owner", password: "owner-password", token: "" })).ok).toBe(
            true
        );

        const rejectedAdd = await owner.request(
            "addMaintenance",
            { ...maintenance(), title: "Rejected atomic" },
            {
                monitors: [{ id: monitorID }, { id: foreignMonitorID }],
                statusPages: [{ id: pageID }],
            }
        );
        expect(rejectedAdd.ok).toBe(false);

        const created = await owner.request(
            "addMaintenance",
            { ...maintenance(), title: "Atomic relations" },
            {
                monitors: [{ id: monitorID }, { id: monitorID }, { id: groupID }],
                statusPages: [{ id: pageID }, { id: pageID }],
            }
        );
        const id = created.maintenanceID;
        expect(typeof id).toBe("number");
        expect(created).toMatchObject({ ok: true });
        const createdMonitors = await owner.request("getMonitorMaintenance", id);
        expect(createdMonitors).toMatchObject({ ok: true });
        expect(createdMonitors.monitors.map(({ id }) => id).sort()).toEqual([monitorID, groupID].sort());
        expect((await owner.request("getMaintenanceStatusPage", id)).statusPages).toEqual([
            { id: pageID, title: "Maintenance one" },
        ]);

        const before = (await owner.request("getMaintenance", id)).maintenance;
        const rejectedEdit = await owner.request(
            "editMaintenance",
            { ...before, title: "Must roll back" },
            {
                monitors: [{ id: foreignMonitorID }],
                statusPages: [{ id: pageTwoID }],
            }
        );
        expect(rejectedEdit.ok).toBe(false);
        expect((await owner.request("getMaintenance", id)).maintenance.title).toBe("Atomic relations");
        expect((await owner.request("getMonitorMaintenance", id)).monitors.map(({ id }) => id).sort()).toEqual(
            [monitorID, groupID].sort()
        );
        expect((await owner.request("getMaintenanceStatusPage", id)).statusPages).toEqual([
            { id: pageID, title: "Maintenance one" },
        ]);

        const saved = await owner.request(
            "editMaintenance",
            { ...before, title: "Atomic relations edited" },
            {
                monitors: [{ id: groupID }],
                statusPages: [{ id: pageTwoID }],
            }
        );
        expect(saved.ok).toBe(true);
        expect((await owner.request("getMaintenance", id)).maintenance.title).toBe("Atomic relations edited");
        expect((await owner.request("getMonitorMaintenance", id)).monitors).toEqual([{ id: groupID }]);
        expect((await owner.request("getMaintenanceStatusPage", id)).statusPages).toEqual([
            { id: pageTwoID, title: "Maintenance two" },
        ]);

        expect((await owner.request("deleteMaintenance", id)).ok).toBe(true);
        await stopApp();
        const resultDB = new Database(path.join(ctx.dataDir, "kuma.db"));
        expect(
            resultDB.query("SELECT COUNT(*) AS count FROM maintenance WHERE title LIKE 'Rejected atomic%'").get()
        ).toEqual({
            count: 0,
        });
        expect(
            resultDB.query("SELECT COUNT(*) AS count FROM monitor_maintenance WHERE maintenance_id = ?").get(id)
        ).toEqual({ count: 0 });
        expect(
            resultDB.query("SELECT COUNT(*) AS count FROM maintenance_status_page WHERE maintenance_id = ?").get(id)
        ).toEqual({ count: 0 });
        resultDB.close();
    }, 120_000);

    test("does not revive paused cron schedules and keeps failed edits atomic", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-maintenance-"));
        let port = await startApp();
        const bootstrap = await connect(port);
        expect((await bootstrap.request("setup", "owner", "owner-password")).ok).toBe(true);
        await stopApp();

        port = await startApp();
        const owner = await connect(port);
        expect((await owner.request("login", { username: "owner", password: "owner-password", token: "" })).ok).toBe(
            true
        );

        const paused = await owner.request("addMaintenance", {
            ...maintenance(),
            title: "Paused cron",
            active: false,
            strategy: "cron",
            cron: "* * * * *",
            durationMinutes: 10,
        });
        expect(paused.ok).toBe(true);
        expect((await owner.request("getMaintenance", paused.maintenanceID)).maintenance).toMatchObject({
            active: false,
            status: "inactive",
            timeslotList: [],
        });

        const cron = await owner.request("addMaintenance", {
            ...maintenance(),
            title: "Atomic cron",
            strategy: "cron",
            cron: "0 10 * * *",
            durationMinutes: 10,
        });
        expect(cron.ok).toBe(true);
        const before = (await owner.request("getMaintenance", cron.maintenanceID)).maintenance;
        const failed = await owner.request("editMaintenance", {
            ...before,
            strategy: "recurring-weekday",
            timeRange: [
                { hours: 10, minutes: 0 },
                { hours: 10, minutes: 30 },
            ],
            weekdays: [],
        });
        expect(failed).toMatchObject({ ok: false });
        expect((await owner.request("getMaintenance", cron.maintenanceID)).maintenance).toMatchObject({
            strategy: "cron",
            cron: "0 10 * * *",
            active: true,
        });

        await stopApp();
        const db = new Database(path.join(ctx.dataDir, "kuma.db"));
        expect(db.query("SELECT strategy, cron, active FROM maintenance WHERE id = ?").get(cron.maintenanceID)).toEqual(
            {
                strategy: "cron",
                cron: "0 10 * * *",
                active: 1,
            }
        );
        expect(
            db.query("SELECT last_start_date FROM maintenance WHERE id = ?").get(paused.maintenanceID).last_start_date
        ).toBeNull();
        db.close();

        port = await startApp();
        const restarted = await connect(port);
        expect(
            (await restarted.request("login", { username: "owner", password: "owner-password", token: "" })).ok
        ).toBe(true);
        expect((await restarted.request("getMaintenance", paused.maintenanceID)).maintenance).toMatchObject({
            active: false,
            status: "inactive",
            timeslotList: [],
        });
    }, 120_000);
});
