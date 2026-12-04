// @ts-nocheck

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import path from "node:path";
import {
    ctx,
    maintenance,
    publicMaintenance,
    publicStatusPage,
    registerCleanup,
    setupStatusPage,
    waitFor,
} from "./harness";

registerCleanup();

describe("maintenance ownership boundaries", () => {
    test("invalidates a prewarmed public status page only after an atomic add commits", async () => {
        const slug = "maintenance-add-cache";
        const { owner, port, statusPageID } = await setupStatusPage(slug);
        expect(await publicMaintenance(port, slug)).toEqual([]);

        const created = await owner.request(
            "addMaintenance",
            { ...maintenance(), title: "Added after prewarm" },
            { monitors: [], statusPages: [{ id: statusPageID }] }
        );
        expect(created.ok).toBe(true);
        expect(await publicMaintenance(port, slug)).toEqual([
            expect.objectContaining({
                id: created.maintenanceID,
                title: "Added after prewarm",
                status: "under-maintenance",
            }),
        ]);
    }, 120_000);

    test("invalidates a prewarmed public status page only after an atomic edit commits", async () => {
        const slug = "maintenance-edit-cache";
        const { owner, port, statusPageID } = await setupStatusPage(slug);
        const now = Date.now();
        const targetSecond = (new Date(now).getUTCSeconds() + 30) % 60;
        const created = await owner.request(
            "addMaintenance",
            {
                ...maintenance(),
                title: "Before edit",
                strategy: "cron",
                cron: `${targetSecond} * * * * *`,
                durationMinutes: 1,
                timezoneOption: "UTC",
                dateRange: [new Date(now - 600_000).toISOString(), new Date(now + 600_000).toISOString()],
            },
            { monitors: [], statusPages: [{ id: statusPageID }] }
        );
        expect(created.ok).toBe(true);
        const prewarmed = await publicStatusPage(port, slug);
        expect(prewarmed.config.title).toBe(slug);
        expect(prewarmed.maintenanceList).toEqual([
            expect.objectContaining({ title: "Before edit", status: "under-maintenance" }),
        ]);

        const before = (await owner.request("getMaintenance", created.maintenanceID)).maintenance;
        const db = new Database(path.join(ctx.dataDir, "kuma.db"));
        const databaseBefore = db.query("SELECT * FROM maintenance WHERE id = ?").get(created.maintenanceID);
        const relationsBefore = db
            .query("SELECT * FROM maintenance_status_page WHERE maintenance_id = ? ORDER BY id")
            .all(created.maintenanceID);
        db.query("UPDATE status_page SET title = ? WHERE id = ?").run("Changed behind cache", statusPageID);
        db.exec(`
            CREATE TABLE maintenance_commit_guard (
                parent_id INTEGER,
                FOREIGN KEY (parent_id) REFERENCES maintenance(id) DEFERRABLE INITIALLY DEFERRED
            );
            CREATE TRIGGER reject_maintenance_edit
            AFTER UPDATE ON maintenance
            WHEN NEW.title = 'Rollback edit'
            BEGIN
                INSERT INTO maintenance_commit_guard (parent_id) VALUES (-1);
            END
        `);
        db.close();
        await Bun.sleep(1_100);
        const rejected = await owner.request(
            "editMaintenance",
            { ...before, title: "Rollback edit" },
            { monitors: [], statusPages: [{ id: statusPageID }] }
        );
        expect(rejected.ok).toBe(false);
        expect((await owner.request("getMaintenance", created.maintenanceID)).maintenance).toEqual(before);
        expect((await publicStatusPage(port, slug)).config.title).toBe(slug);

        const cleanupDB = new Database(path.join(ctx.dataDir, "kuma.db"));
        expect(cleanupDB.query("SELECT * FROM maintenance WHERE id = ?").get(created.maintenanceID)).toEqual(
            databaseBefore
        );
        expect(
            cleanupDB
                .query("SELECT * FROM maintenance_status_page WHERE maintenance_id = ? ORDER BY id")
                .all(created.maintenanceID)
        ).toEqual(relationsBefore);
        cleanupDB.exec("DROP TRIGGER reject_maintenance_edit");
        cleanupDB.close();
        const edited = await owner.request(
            "editMaintenance",
            { ...before, title: "After edit" },
            { monitors: [], statusPages: [{ id: statusPageID }] }
        );
        expect(edited.ok).toBe(true);
        const refreshed = await publicStatusPage(port, slug);
        expect(refreshed.config.title).toBe("Changed behind cache");
        expect(refreshed.maintenanceList).toEqual([expect.objectContaining({ title: "After edit" })]);

        const detached = await owner.request(
            "editMaintenance",
            { ...before, title: "Detached" },
            {
                monitors: [],
                statusPages: [],
            }
        );
        expect(detached.ok).toBe(true);
        expect(await publicMaintenance(port, slug)).toEqual([]);

        expect(
            (await owner.request("addMaintenanceStatusPage", created.maintenanceID, [{ id: statusPageID }])).ok
        ).toBe(true);
        expect(await publicMaintenance(port, slug)).toEqual([expect.objectContaining({ title: "Detached" })]);
    }, 120_000);

    test("invalidates a prewarmed public status page when a cron window starts", async () => {
        const slug = "maintenance-cron-cache";
        const { owner, port, statusPageID } = await setupStatusPage(slug);
        const now = Date.now();
        const created = await owner.request(
            "addMaintenance",
            {
                ...maintenance(),
                title: "Cron after prewarm",
                strategy: "cron",
                cron: "* * * * * *",
                durationMinutes: 1,
                timezoneOption: "UTC",
                dateRange: [new Date(now + 4_000).toISOString(), new Date(now + 70_000).toISOString()],
            },
            { monitors: [], statusPages: [{ id: statusPageID }] }
        );
        expect(created.ok).toBe(true);
        expect(await publicMaintenance(port, slug)).toEqual([]);

        await waitFor(async () => {
            const result = await owner.request("getMaintenance", created.maintenanceID);
            return result.maintenance.status === "under-maintenance";
        }, 15_000);
        expect(await publicMaintenance(port, slug)).toEqual([
            expect.objectContaining({ title: "Cron after prewarm", status: "under-maintenance" }),
        ]);
    }, 120_000);
});
