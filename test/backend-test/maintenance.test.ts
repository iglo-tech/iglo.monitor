// @ts-nocheck

import { defaultAppConfig, unusedDataPaths } from "@/../test/app-config";
import { afterEach, beforeEach, describe, expect, test, setSystemTime } from "bun:test";
import { Cron } from "croner";
import dayjs from "dayjs";
import timezone from "@/modules/dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readMaintenanceInput } from "@/server/maintenance/input";
import { Maintenance } from "@/server/maintenance/maintenance";
import { MaintenanceRepository } from "@/server/repositories/maintenances";
import { SQLiteStore } from "@/server/sqlite-store";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { makeRepositories } from "@/../test/repositories";
import { makeSettings } from "@/../test/settings";
import { maintenanceSocketHandler } from "@/server/socket-handlers/maintenance-socket-handler";

dayjs.extend(utc);
dayjs.extend(timezone);

const addRow = (repositories, maintenance) =>
    repositories.runPromise(MaintenanceRepository.use(({ add }) => add(maintenance.export(), [])));

describe("maintenance validation and timer lifecycle", () => {
    const originalClearTimeout = global.clearTimeout;
    let runtimeStore;
    let runtimeSettings;
    let runtimeServer;
    let repositories;
    let originals;

    beforeEach(() => {
        runtimeStore = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
        runtimeSettings = makeSettings(runtimeStore);
        repositories = makeRepositories(runtimeStore);
        runtimeServer = new IgloMonitorServer(
            runtimeStore,
            runtimeSettings,
            defaultAppConfig,
            unusedDataPaths,
            () => {},
            repositories
        );
        originals = {
            sendMaintenanceList: runtimeServer.sendMaintenanceList,
            sendMaintenanceListByUserID: runtimeServer.sendMaintenanceListByUserID,
            getTimezone: runtimeServer.getTimezone,
        };
    });

    afterEach(async () => {
        setSystemTime();
        global.clearTimeout = originalClearTimeout;
        runtimeServer.sendMaintenanceList = originals.sendMaintenanceList;
        runtimeServer.sendMaintenanceListByUserID = originals.sendMaintenanceListByUserID;
        runtimeServer.getTimezone = originals.getTimezone;
        await runtimeSettings.dispose();
        await repositories.dispose();
        await runtimeStore.close();
    });

    const schedule = (strategy, overrides = {}) => ({
        title: "Window",
        description: "",
        active: true,
        strategy,
        intervalDay: 1,
        timezoneOption: "Europe/Warsaw",
        dateRange: [null, null],
        timeRange: [
            { hours: 10, minutes: 0 },
            { hours: 11, minutes: 0 },
        ],
        weekdays: [],
        daysOfMonth: [],
        durationMinutes: 60,
        cron: "0 10 * * *",
        ...overrides,
    });

    test("rejects malformed schedules at the socket boundary", async () => {
        const base = {
            title: "Window",
            description: "",
            active: true,
            strategy: "single",
            intervalDay: 1,
            timezoneOption: "UTC",
            dateRange: ["2026-01-01T10:00", "2026-01-01T11:00"],
            timeRange: [
                { hours: 10, minutes: 0 },
                { hours: 11, minutes: 0 },
            ],
            weekdays: [],
            daysOfMonth: [],
            durationMinutes: 60,
            cron: "0 10 * * *",
        };

        for (const invalid of [
            { ...base, title: "" },
            { ...base, strategy: "not-a-strategy" },
            { ...base, timezoneOption: "Mars/Olympus" },
            { ...base, dateRange: [base.dateRange[1], base.dateRange[0]] },
            { ...base, dateRange: [null, base.dateRange[1]] },
            { ...base, strategy: "cron", durationMinutes: 0 },
            { ...base, strategy: "cron", durationMinutes: 24 * 60 + 1 },
            {
                ...base,
                strategy: "recurring-weekday",
                timeRange: [
                    { hours: 10, minutes: 0 },
                    { hours: 10, minutes: 0 },
                ],
            },
        ]) {
            expect(() => readMaintenanceInput(invalid)).toThrow();
        }
    });

    test("stopping maintenance clears its start, end, and active-window timers", () => {
        const clearedTimers = [];
        global.clearTimeout = (timer) => clearedTimers.push(timer);
        const stoppedJobs = [];
        const maintenance = {
            modelMeta: {
                job: { stop: () => stoppedJobs.push("start") },
                endJob: { stop: () => stoppedJobs.push("end") },
                durationTimeout: 42,
            },
        };

        Maintenance.prototype.stop.call(maintenance);

        expect(stoppedJobs).toEqual(["start", "end"]);
        expect(clearedTimers).toEqual([42]);
        expect(maintenance.modelMeta.job).toBeUndefined();
        expect(maintenance.modelMeta.endJob).toBeUndefined();
        expect(maintenance.modelMeta.durationTimeout).toBeUndefined();
    });

    test("uses the supplied runtime server for SAME_AS_SERVER monitor maintenance", async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-monitor-maintenance-"));
        try {
            await runtimeStore.connect({
                sqlitePath: path.join(directory, "kuma.db"),
                templatePath: path.join(process.cwd(), "out/kuma.db"),
                testMode: true,
            });
            await runtimeStore.exec(
                "INSERT INTO monitor (id, name, active, interval, type) VALUES (1, 'Test', 1, 60, 'http')"
            );
            await runtimeStore.exec(
                "INSERT INTO monitor (id, name, active, interval, type, parent) VALUES (2, 'Child', 1, 60, 'http', 1)"
            );
            const maintenance = Object.assign(new Maintenance(), {
                title: "Server timezone window",
                description: "",
                active: true,
                strategy: "single",
                start_date: runtimeStore.isoDateTime(dayjs.utc().subtract(1, "hour")),
                end_date: runtimeStore.isoDateTime(dayjs.utc().add(1, "hour")),
                timezone: "SAME_AS_SERVER",
            });
            maintenance.id = await addRow(repositories, maintenance);
            await runtimeStore.exec("INSERT INTO monitor_maintenance (monitor_id, maintenance_id) VALUES (1, ?)", [
                maintenance.id,
            ]);

            let timezoneCalls = 0;
            const runtimeServer = {
                getMaintenance(id) {
                    return id === maintenance.id ? maintenance : null;
                },
                async getTimezone() {
                    timezoneCalls++;
                    return "UTC";
                },
            };

            const { default: Monitor } = await import("@/server/model/monitor");
            expect(await Monitor.isUnderMaintenance(runtimeStore, 1, runtimeServer)).toBe(true);
            expect(await Monitor.isUnderMaintenance(runtimeStore, 2, runtimeServer)).toBe(true);
            expect(timezoneCalls).toBeGreaterThan(0);
        } finally {
            await runtimeStore.close();
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    test("paused schedules never recreate a cron job or timeout on reload", async () => {
        const clearedTimers = [];
        global.clearTimeout = (timer) => clearedTimers.push(timer);
        const maintenance = new Maintenance();
        Object.assign(maintenance, {
            id: 1,
            active: 0,
            strategy: "cron",
            cron: "* * * * *",
            duration: 60,
            timezone: "UTC",
            modelMeta: { job: { stop() {} }, durationTimeout: 99, status: "under-maintenance" },
        });

        await maintenance.run(repositories, runtimeServer, true, false);

        expect(maintenance.modelMeta.job).toBeUndefined();
        expect(maintenance.modelMeta.durationTimeout).toBeUndefined();
        expect(maintenance.modelMeta.status).toBeUndefined();
        expect(clearedTimers).toEqual([99]);
    });

    test("serializes malformed legacy lists safely", async () => {
        const maintenance = new Maintenance();
        Object.assign(maintenance, {
            id: 1,
            title: "Legacy",
            description: "",
            active: false,
            strategy: "manual",
            weekdays: "{",
            days_of_month: "not-json",
        });
        maintenance.getTimezone = async () => "UTC";
        maintenance.getTimezoneOffset = async () => "+00:00";

        await expect(maintenance.toJSON(runtimeServer)).resolves.toMatchObject({
            weekdays: [],
            daysOfMonth: [],
            status: "inactive",
        });
    });

    test("generates all six strategies and calendar boundaries deterministically", async () => {
        const cases = [
            ["manual", {}, undefined, undefined],
            ["single", { dateRange: ["2028-02-29T10:00", "2028-02-29T11:00"] }, undefined, undefined],
            ["cron", {}, "0 10 * * *", 3600],
            ["recurring-interval", { intervalDay: 2 }, "0 10  * * *", 3600],
            ["recurring-weekday", { weekdays: [0, 1, 6] }, "0 10 * * 0,1,6", 3600],
            ["recurring-day-of-month", { daysOfMonth: [1, 31, "lastDay1"] }, "0 10 1,31,L * *", 3600],
        ];

        for (const [strategy, overrides, expectedCron, expectedDuration] of cases) {
            const model = readMaintenanceInput(schedule(strategy, overrides));
            expect(model.cron).toBe(expectedCron);
            expect(model.duration).toBe(expectedDuration);
        }

        const crossMidnight = readMaintenanceInput(
            schedule("recurring-weekday", {
                weekdays: [1],
                timeRange: [
                    { hours: 23, minutes: 0 },
                    { hours: 1, minutes: 0 },
                ],
            })
        );
        expect(crossMidnight.duration).toBe(7200);

        const monthEnd = new Cron("0 10 L * *", { timezone: "Europe/Warsaw", paused: true });
        expect(monthEnd.nextRun(new Date("2028-02-01T00:00:00Z")).toISOString()).toBe("2028-02-29T09:00:00.000Z");
        monthEnd.stop();

        const springDST = new Cron("30 2 * * *", { timezone: "Europe/Warsaw", paused: true });
        const springRuns = springDST.nextRuns(3, new Date("2026-03-28T00:00:00Z")).map((date) => date.toISOString());
        expect(springRuns).toEqual([
            "2026-03-28T01:30:00.000Z",
            "2026-03-29T01:00:00.000Z",
            "2026-03-30T00:30:00.000Z",
        ]);
        springDST.stop();

        const autumnDST = new Cron("30 2 * * *", { timezone: "Europe/Warsaw", paused: true });
        expect(autumnDST.nextRuns(3, new Date("2026-10-24T00:00:00Z")).map((date) => date.toISOString())).toEqual([
            "2026-10-24T00:30:00.000Z",
            "2026-10-25T00:30:00.000Z",
            "2026-10-26T01:30:00.000Z",
        ]);
        autumnDST.stop();
    });

    test("calculates recurring end instants in the schedule timezone across DST and calendar boundaries", async () => {
        const maintenance = new Maintenance();
        Object.assign(maintenance, {
            start_time: "01:30",
            end_time: "03:30",
            timezone: "Europe/Warsaw",
        });

        expect(await maintenance.getTimeslot(runtimeServer, new Date("2026-03-29T00:30:00.000Z"))).toEqual({
            startDate: "2026-03-29T00:30:00.000Z",
            endDate: "2026-03-29T01:30:00.000Z",
        });
        expect(await maintenance.getTimeslot(runtimeServer, new Date("2026-10-24T23:30:00.000Z"))).toEqual({
            startDate: "2026-10-24T23:30:00.000Z",
            endDate: "2026-10-25T02:30:00.000Z",
        });

        maintenance.end_time = "02:30";
        expect(await maintenance.getTimeslot(runtimeServer, new Date("2026-03-29T00:30:00.000Z"))).toEqual({
            startDate: "2026-03-29T00:30:00.000Z",
            endDate: "2026-03-29T01:00:00.000Z",
        });
        expect(await maintenance.getTimeslot(runtimeServer, new Date("2026-10-24T23:30:00.000Z"))).toEqual({
            startDate: "2026-10-24T23:30:00.000Z",
            endDate: "2026-10-25T00:30:00.000Z",
        });

        maintenance.start_time = "23:30";
        maintenance.end_time = "01:15";
        expect(await maintenance.getTimeslot(runtimeServer, new Date("2028-02-29T22:30:00.000Z"))).toEqual({
            startDate: "2028-02-29T22:30:00.000Z",
            endDate: "2028-03-01T00:15:00.000Z",
        });
        expect(await maintenance.getTimeslot(runtimeServer, new Date("2026-03-28T22:30:00.000Z"))).toEqual({
            startDate: "2026-03-28T22:30:00.000Z",
            endDate: "2026-03-29T00:15:00.000Z",
        });

        maintenance.start_time = "02:00";
        maintenance.end_time = "03:00";
        expect(await maintenance.getTimeslot(runtimeServer, new Date("2026-03-29T01:00:00.000Z"))).toEqual({
            startDate: "2026-03-29T01:00:00.000Z",
            endDate: "2026-03-29T02:00:00.000Z",
        });

        maintenance.start_time = "02:30";
        expect(await maintenance.getTimeslot(runtimeServer, new Date("2026-03-29T01:30:00.000Z"))).toEqual({
            startDate: "2026-03-29T01:30:00.000Z",
            endDate: "2026-03-29T02:00:00.000Z",
        });
    });

    test("falls back to the server timezone when serializing a malformed legacy timezone", async () => {
        runtimeServer.getTimezone = async () => "UTC";
        const maintenance = Object.assign(new Maintenance(), {
            id: 1,
            title: "Legacy timezone",
            description: "",
            active: false,
            strategy: "manual",
            timezone: "Mars/Olympus",
        });

        await expect(maintenance.toJSON(runtimeServer)).resolves.toMatchObject({
            id: 1,
            title: "Legacy timezone",
            timezone: expect.any(String),
            timezoneOption: "Mars/Olympus",
            status: "inactive",
        });
    });

    test("single windows restore exactly one guarded end job and stop every callback", async () => {
        const now = Date.now();
        const date = (offset) => new Date(now + offset).toISOString();
        const active = Object.assign(new Maintenance(), {
            id: 1,
            user_id: 1,
            active: 1,
            strategy: "single",
            timezone: "UTC",
            start_date: date(-60_000),
            end_date: date(60_000),
        });

        await active.run(repositories, runtimeServer, true, false);
        expect(active.modelMeta.job).toBeUndefined();
        expect(active.modelMeta.endJob).toBeDefined();
        const staleEnd = active.modelMeta.endJob.fn;
        active.stop();
        await expect(staleEnd()).resolves.toBeUndefined();
        expect(active.modelMeta.job).toBeUndefined();
        expect(active.modelMeta.endJob).toBeUndefined();

        const future = Object.assign(new Maintenance(), {
            id: 2,
            user_id: 1,
            active: 1,
            strategy: "single",
            timezone: "UTC",
            start_date: date(60_000),
            end_date: date(120_000),
        });
        await future.run(repositories, runtimeServer, true, false);
        expect(future.modelMeta.job).toBeDefined();
        expect(future.modelMeta.endJob).toBeDefined();
        future.stop();

        const ended = Object.assign(new Maintenance(), {
            id: 3,
            user_id: 1,
            active: 1,
            strategy: "single",
            timezone: "UTC",
            start_date: date(-120_000),
            end_date: date(-60_000),
        });
        await ended.run(repositories, runtimeServer, true, false);
        expect(ended.modelMeta.job).toBeUndefined();
        expect(ended.modelMeta.endJob).toBeUndefined();
    });

    test("keeps exactly one job across twenty reloads and blocks callbacks after stop", async () => {
        const maintenance = Object.assign(new Maintenance(), {
            id: 1,
            user_id: 1,
            active: 1,
            strategy: "cron",
            cron: "0 10 * * *",
            duration: 60,
            timezone: "UTC",
            start_date: "2020-01-01T00:00",
        });
        const previousJobs = [];

        for (let index = 0; index < 20; index++) {
            await maintenance.run(repositories, runtimeServer, true, false);
            expect(maintenance.modelMeta.job).toBeDefined();
            expect(previousJobs.every((job) => job.isStopped())).toBe(true);
            previousJobs.push(maintenance.modelMeta.job);
        }

        let releaseTimezone;
        let timezoneCalls = 0;
        maintenance.getTimezone = () => {
            timezoneCalls++;
            if (timezoneCalls !== 2) {
                return Promise.resolve("UTC");
            }
            return new Promise((resolve) => (releaseTimezone = resolve));
        };
        setSystemTime(new Date("2027-01-10T09:00:00Z"));
        await maintenance.run(repositories, runtimeServer, true, false);
        setSystemTime(new Date("2027-01-10T10:00:00Z"));
        const pendingCallback = maintenance.modelMeta.job.fn();
        await Bun.sleep(0);
        maintenance.stop();
        repositories.runPromise = async () => {
            throw new Error("stopped callbacks must not persist");
        };
        releaseTimezone("UTC");
        await expect(pendingCallback).resolves.toBeUndefined();
        expect(maintenance.modelMeta.job).toBeUndefined();
        expect(maintenance.modelMeta.endJob).toBeUndefined();
        expect(maintenance.modelMeta.durationTimeout).toBeUndefined();
        expect(maintenance.modelMeta.status).toBeUndefined();
        expect(maintenance.last_start_date).toBeUndefined();
    });

    test("does not recreate an active-window timeout after stop while its end is resolved", async () => {
        const maintenance = Object.assign(new Maintenance(), {
            id: 1,
            user_id: 1,
            active: 1,
            strategy: "cron",
            cron: "0 10 * * *",
            duration: 60,
            timezone: "UTC",
        });
        setSystemTime(new Date("2027-01-10T09:00:00Z"));
        await maintenance.run(repositories, runtimeServer, true, false);
        setSystemTime(new Date("2027-01-10T10:00:00Z"));

        // The job reads the timezone to find its window, and once more to open it.
        let reads = 0;
        let releaseTimezone;
        maintenance.getTimezone = async () =>
            ++reads === 2 ? new Promise((resolve) => (releaseTimezone = resolve)) : "UTC";
        const pendingCallback = maintenance.modelMeta.job.fn();
        await Bun.sleep(0);
        maintenance.stop();
        repositories.runPromise = async () => {
            throw new Error("stopped callbacks must not persist");
        };
        expect(reads).toBe(2);
        releaseTimezone("UTC");

        await expect(pendingCallback).resolves.toBeUndefined();
        expect(maintenance.modelMeta.job).toBeUndefined();
        expect(maintenance.modelMeta.durationTimeout).toBeUndefined();
        expect(maintenance.modelMeta.status).toBeUndefined();
        expect(maintenance.last_start_date).toBeUndefined();
    });

    test("rehydrates an active window without persistence or publication and keeps one timer set", async () => {
        let stores = 0;
        let publications = 0;
        repositories.runPromise = async () => stores++;
        runtimeServer.sendMaintenanceListByUserID = async () => publications++;
        const maintenance = Object.assign(new Maintenance(), {
            id: 1,
            user_id: 1,
            active: 1,
            strategy: "cron",
            cron: "* * * * * *",
            duration: 60,
            timezone: "UTC",
            last_start_date: "2026-01-01 00:00:00",
        });
        const previousJobs = [];

        for (let index = 0; index < 20; index++) {
            await maintenance.run(repositories, runtimeServer, true, true);
            expect(maintenance.modelMeta.job).toBeDefined();
            expect(maintenance.modelMeta.durationTimeout).toBeDefined();
            expect(previousJobs.every((job) => job.isStopped())).toBe(true);
            previousJobs.push(maintenance.modelMeta.job);
        }

        expect(stores).toBe(0);
        expect(publications).toBe(0);
        expect(maintenance.last_start_date).toBe("2026-01-01 00:00:00");
        await maintenance.modelMeta.job.fn();
        expect(stores).toBe(1);
        expect(maintenance.last_start_date).not.toBe("2026-01-01 00:00:00");
        maintenance.stop();
    });

    test("stores a pause that follows an edit whose commit fails", async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-maintenance-isolation-"));
        const sqlitePath = path.join(directory, "kuma.db");
        const server = runtimeServer;
        const previousMaintenanceList = server.maintenanceList;

        try {
            await runtimeStore.connect({
                sqlitePath,
                templatePath: path.join(process.cwd(), "out/kuma.db"),
                testMode: true,
            });
            await runtimeStore.exec("INSERT INTO user (id, username, password, active) VALUES (?, ?, ?, ?)", [
                1,
                "owner",
                "hash",
                1,
            ]);
            const model = Object.assign(new Maintenance(), {
                title: "Before edit",
                description: "",
                user_id: 1,
                active: 1,
                strategy: "manual",
                interval_day: 1,
                timezone: "UTC",
                weekdays: "[]",
                days_of_month: "[]",
            });
            const maintenanceID = await addRow(repositories, model);
            model.id = maintenanceID;
            server.maintenanceList = { [maintenanceID]: model };
            server.sendMaintenanceList = async () => server.maintenanceList;

            await runtimeStore.exec(
                "CREATE TABLE maintenance_commit_guard (parent_id INTEGER REFERENCES maintenance(id) DEFERRABLE INITIALLY DEFERRED)"
            );
            await runtimeStore.exec(`
                CREATE TRIGGER reject_isolated_maintenance_edit
                AFTER UPDATE ON maintenance
                WHEN NEW.title = 'Rollback edit'
                BEGIN
                    INSERT INTO maintenance_commit_guard (parent_id) VALUES (-1);
                END
            `);

            const handlers = new Map();
            maintenanceSocketHandler(
                {
                    userID: 1,
                    on(event, handler) {
                        handlers.set(event, handler);
                    },
                },
                repositories,
                server
            );
            const editCallbacks = [];
            const pauseCallbacks = [];

            const editTask = handlers.get("editMaintenance")(
                {
                    id: maintenanceID,
                    title: "Rollback edit",
                    description: "",
                    active: true,
                    strategy: "manual",
                    intervalDay: 1,
                    timezoneOption: "UTC",
                    dateRange: [null, null],
                    timeRange: [
                        { hours: 10, minutes: 0 },
                        { hours: 11, minutes: 0 },
                    ],
                    weekdays: [],
                    daysOfMonth: [],
                    durationMinutes: 60,
                    cron: "0 10 * * *",
                },
                (result) => editCallbacks.push(result)
            );
            const pauseTask = handlers.get("pauseMaintenance")(maintenanceID, (result) => pauseCallbacks.push(result));

            await Promise.all([editTask, pauseTask]);

            expect(editCallbacks).toHaveLength(1);
            expect(editCallbacks[0]).toMatchObject({ ok: false });
            expect(pauseCallbacks).toEqual([{ ok: true, msg: "successPaused", msgi18n: true }]);
            expect(server.maintenanceList[maintenanceID]).toBe(model);
            expect(model.active).toBe(false);
            expect(
                await runtimeStore.getRow("SELECT title, active FROM maintenance WHERE id = ?", [maintenanceID])
            ).toEqual({
                title: "Before edit",
                active: 0,
            });
        } finally {
            server.sendMaintenanceList = originals.sendMaintenanceList;
            server.maintenanceList = previousMaintenanceList;
            await runtimeStore.close();
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    test("uses the supplied store and keeps maintenance ownership isolated", async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-maintenance-stores-"));
        const first = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
        const second = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
        const [firstRepositories, secondRepositories] = [first, second].map(makeRepositories);
        const socket = (userID, handlers) => ({
            userID,
            on(event, handler) {
                handlers.set(event, handler);
            },
        });
        const runtime = () => ({
            maintenanceList: {},
            maintenanceOperations: new Map(),
            getMaintenance(id) {
                return this.maintenanceList[id] || null;
            },
            async getTimezone() {
                return "UTC";
            },
            async sendMaintenanceList() {},
            async sendMaintenanceListByUserID() {},
        });
        try {
            await Promise.all([
                first.connect({
                    sqlitePath: path.join(directory, "first.db"),
                    templatePath: path.join(process.cwd(), "out/kuma.db"),
                    testMode: true,
                }),
                second.connect({
                    sqlitePath: path.join(directory, "second.db"),
                    templatePath: path.join(process.cwd(), "out/kuma.db"),
                    testMode: true,
                }),
            ]);
            await Promise.all([
                first.exec("INSERT INTO user (id, username, password, active) VALUES (1, 'first', 'hash', 1)"),
                second.exec("INSERT INTO user (id, username, password, active) VALUES (2, 'second', 'hash', 1)"),
            ]);
            const firstHandlers = new Map();
            const secondHandlers = new Map();
            const firstRuntime = runtime();
            const secondRuntime = runtime();
            maintenanceSocketHandler(socket(1, firstHandlers), firstRepositories, firstRuntime);
            maintenanceSocketHandler(socket(2, secondHandlers), secondRepositories, secondRuntime);

            const firstResult = [];
            const secondResult = [];
            await firstHandlers.get("addMaintenance")(
                { ...schedule("manual", { timezoneOption: "UTC" }), title: "First" },
                (result) => firstResult.push(result)
            );
            await secondHandlers.get("addMaintenance")(
                { ...schedule("manual", { timezoneOption: "UTC" }), title: "Second" },
                (result) => secondResult.push(result)
            );

            expect(firstResult[0].ok).toBe(true);
            expect(secondResult[0].ok).toBe(true);
            expect(await first.getCell("SELECT title FROM maintenance WHERE id = 1")).toBe("First");
            expect(await second.getCell("SELECT title FROM maintenance WHERE id = 1")).toBe("Second");

            const foreignHandlers = new Map();
            maintenanceSocketHandler(socket(3, foreignHandlers), firstRepositories, firstRuntime);
            const denied = [];
            await foreignHandlers.get("deleteMaintenance")(1, (result) => denied.push(result));
            expect(denied).toEqual([{ ok: false, msg: "Maintenance not found" }]);
            expect(await first.count("maintenance")).toBe(1);
            expect(await second.count("maintenance")).toBe(1);
        } finally {
            await Promise.all([firstRepositories.dispose(), secondRepositories.dispose()]);
            await Promise.all([first.close(), second.close()]);
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
});
