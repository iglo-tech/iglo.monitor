import { afterEach, beforeEach, expect, test } from "bun:test";
import dayjs from "dayjs";
import timezone from "dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultAppConfig } from "@/../test/app-config";
import type Maintenance from "@/server/model/maintenance";
import { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { dataPathsIn } from "@/server/services/data-directory";
import { Settings } from "@/server/settings";
import { maintenanceSocketHandler } from "@/server/socket-handlers/maintenance-socket-handler";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";

dayjs.extend(utc);
dayjs.extend(timezone);

// Bug #286 blocked the database for good, so a regression must fail the test instead of stopping the gate.
const TIME_LIMIT = 5000;
const REPLY_LIMIT = 1000;

type Handler = (...args: Array<unknown>) => Promise<void>;

let directory: string;
let store: SQLiteStore;
let settings: Settings;
let server: IgloMonitorServer;
let handlers: Map<string, Handler>;

const announce = async () => ({});

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-maintenance-transaction-"));
    store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    await store.exec("INSERT INTO user (id, username, password, active) VALUES (1, 'owner', 'hash', 1)");
    await store.exec("INSERT INTO setting (key, value) VALUES ('serverTimezone', '\"Asia/Tokyo\"')");
    settings = new Settings(store);
    server = new IgloMonitorServer(store, settings, defaultAppConfig, dataPathsIn(directory));
    server.sendMaintenanceList = announce;
    server.sendMaintenanceListByUserID = announce;
    handlers = new Map();
    const socket = { userID: 1, on: (event: string, handler: Handler) => handlers.set(event, handler) };
    maintenanceSocketHandler(socket, store, server);
});

afterEach(async () => {
    for (const started of maintenances()) {
        started.stop();
    }
    settings.stopCacheCleaner();
    // After a deadlock, closing would wait for the open transaction too.
    await answer(store.close());
    fs.rmSync(directory, { recursive: true, force: true });
});

const maintenances = (): Array<Maintenance> => Object.values(server.maintenanceList);

const answer = (promise: Promise<unknown>) => Promise.race([promise, Bun.sleep(REPLY_LIMIT).then(() => "no answer")]);

const request = (event: string, input: typeof maintenance & { strategy: string; id?: number }) =>
    answer(
        new Promise((resolve, reject) => {
            handlers.get(event)?.(input, { monitors: [] }, resolve).catch(reject);
        })
    );

const stored = () => answer(store.getAll("SELECT * FROM maintenance"));

/** What the cache cleaner does one to two minutes after the last read. */
const expireSettings = () => settings.deleteCache(["serverTimezone"]);

const time = (hours: number) => ({ hours, minutes: 0 });
const maintenance = {
    title: "Window",
    description: "",
    active: true,
    intervalDay: 1,
    timezoneOption: "SAME_AS_SERVER",
    dateRange: ["2020-01-01 00:00:00", "2999-01-01 00:00:00"],
    // Open all day but for one hour, so that a start usually finds a window that is already running.
    timeRange: [time(1), time(0)],
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    daysOfMonth: Array.from({ length: 31 }, (_, index) => index + 1),
    durationMinutes: 1440,
    cron: "0 0 * * *",
};

const strategies = ["manual", "single", "cron", "recurring-interval", "recurring-weekday", "recurring-day-of-month"];

test.each(strategies)(
    "adding a %s maintenance works when the server timezone is not cached",
    async (strategy) => {
        expireSettings();
        const reply = await request("addMaintenance", { ...maintenance, strategy });
        expect(reply).toMatchObject({ ok: true, maintenanceID: 1 });
        expect(await answer(store.getCol("SELECT title FROM maintenance"))).toEqual(["Window"]);
    },
    TIME_LIMIT
);

test.each(strategies)(
    "editing a %s maintenance works when the server timezone is not cached",
    async (strategy) => {
        await settings.get("serverTimezone");
        await request("addMaintenance", { ...maintenance, strategy });
        expireSettings();
        const reply = await request("editMaintenance", { ...maintenance, strategy, id: 1, title: "Edited" });
        expect(reply).toMatchObject({ ok: true, maintenanceID: 1 });
        expect(await answer(store.getCol("SELECT title FROM maintenance"))).toEqual(["Edited"]);
    },
    TIME_LIMIT
);

test(
    "a maintenance that cannot start is not stored",
    async () => {
        await settings.get("serverTimezone");
        await request("addMaintenance", { ...maintenance, strategy: "manual" });
        const before = await stored();
        server.getTimezone = async () => "Not/AZone";
        const broken = { ...maintenance, strategy: "single" };
        expect(await request("addMaintenance", broken)).toMatchObject({ ok: false });
        expect(await request("editMaintenance", { ...broken, id: 1 })).toMatchObject({ ok: false });
        expect(await stored()).toEqual(before);
    },
    TIME_LIMIT
);

test(
    "a job of the maintenance uses the timezone of the moment when it runs",
    async () => {
        await settings.get("serverTimezone");
        await request("addMaintenance", { ...maintenance, strategy: "cron", cron: "* * * * * *" });
        const { promise: read, resolve } = Promise.withResolvers<string>();
        server.getTimezone = async () => {
            resolve("read");
            return "America/New_York";
        };
        expect(await Promise.race([read, Bun.sleep(3000).then(() => "no read")])).toBe("read");
    },
    TIME_LIMIT
);
