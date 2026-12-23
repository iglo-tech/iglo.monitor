import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import dayjs from "dayjs";
import timezone from "@/modules/dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Maintenance from "@/server/model/maintenance";
import { IgloMonitorServer } from "@/server/iglo-monitor-server";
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
    server = new IgloMonitorServer(store, settings);
    // A TZ in the environment of the tests would replace the setting.
    Object.assign(server, { environmentTimezone: undefined });
    server.sendMaintenanceList = announce;
    server.sendMaintenanceListByUserID = announce;
    handlers = new Map();
    const socket = { userID: 1, on: (event: string, handler: Handler) => handlers.set(event, handler) };
    maintenanceSocketHandler(socket, store, server);
});

afterEach(async () => {
    setSystemTime();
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

const starts = () => answer(store.getCol("SELECT last_start_date FROM maintenance"));
const nextSlots = async () => {
    const { timeslotList } = await maintenances()[0].toJSON(server);
    return timeslotList.map(({ startDate }: { startDate: string }) => startDate);
};
const resume = () =>
    answer(
        new Promise((resolve, reject) => {
            handlers.get("resumeMaintenance")?.(1, resolve).catch(reject);
        })
    );
/** Makes the commit fail, after every write of the request has succeeded. */
const refuseCommit = async () => {
    await store.exec(
        "CREATE TABLE commit_guard (parent_id INTEGER REFERENCES maintenance(id) DEFERRABLE INITIALLY DEFERRED)"
    );
    for (const event of ["INSERT", "UPDATE"]) {
        await store.exec(`CREATE TRIGGER refuse_${event} AFTER ${event} ON maintenance WHEN NEW.title = 'Refused'
            BEGIN INSERT INTO commit_guard (parent_id) VALUES (-1); END`);
    }
};

const restart = async () => {
    for (const started of maintenances()) {
        started.stop();
    }
    server.maintenanceList = {};
    await server.loadMaintenanceList();
};

const setLast = async (last: string) => {
    maintenances()[0].last_start_date = last;
    await store.exec("UPDATE maintenance SET last_start_date = ?", [last]);
};

describe.each(["UTC", "America/New_York"])("the start of a running window, on a host in %s", (host) => {
    const { TZ: originalHost } = process.env;
    const interval = {
        ...maintenance,
        strategy: "recurring-interval",
        timezoneOption: "UTC",
        dateRange: ["2027-01-01 00:00:00", null],
    };
    // The window is open at `now`. The last one that was stored opened at `last`.
    const evening = { intervalDay: 3, hours: [22, 23], last: "16 22", start: "19 22", next: "22T22" };
    const windows = [
        { ...evening, name: "of an evening", now: "19T22:30" },
        { ...evening, name: "after midnight", now: "20T00:30", hours: [22, 1] },
        {
            name: "after midnight in another zone",
            now: "19T15:30",
            intervalDay: 3,
            hours: [22, 1],
            timezoneOption: "Asia/Tokyo",
            last: "16 13",
            start: "19 13",
            next: "22T13",
        },
        {
            name: "on another date than the last",
            now: "18T00:30",
            intervalDay: 2,
            hours: [0, 1],
            last: "16 22",
            start: "18 00",
            next: "20T00",
        },
    ].map(({ name, now, hours, last, start, next, ...values }) => ({
        name,
        now: new Date(`2027-01-${now}:00Z`),
        values: { ...interval, ...values, timeRange: hours.map(time) },
        last: `2027-01-${last}:00:00`,
        start: `2027-01-${start}:00:00`,
        next: `2027-01-${next}:00:00.000Z`,
    }));

    const paths = {
        "a server start": async (values: typeof interval, last: string) => {
            await request("addMaintenance", { ...values, active: false });
            await setLast(last);
            await store.exec("UPDATE maintenance SET active = 1");
            await restart();
        },
        "a resume": async (values: typeof interval, last: string) => {
            await request("addMaintenance", { ...values, active: false });
            await setLast(last);
            expect(await resume()).toMatchObject({ ok: true });
        },
        "an edit": async (values: typeof interval, last: string) => {
            await request("addMaintenance", { ...values, timeRange: [time(10), time(11)] });
            await setLast(last);
            expect(await request("editMaintenance", { ...values, id: 1 })).toMatchObject({ ok: true });
        },
        "an add": async (values: typeof interval) => {
            expect(await request("addMaintenance", values)).toMatchObject({ ok: true });
        },
    };

    beforeEach(() => {
        process.env.TZ = host;
    });
    afterEach(() => {
        if (originalHost === undefined) {
            delete process.env.TZ;
        } else {
            process.env.TZ = originalHost;
        }
    });

    describe.each(Object.entries(paths))("is stored by %s", (_name, open) => {
        test.each(windows)(
            "for a window $name, and the next one follows after the interval",
            async ({ now, values, last, start, next }) => {
                setSystemTime(now);
                await open(values, last);
                expect(await maintenances()[0].getStatus(server)).toBe("under-maintenance");
                expect(await starts()).toEqual([start]);
                const slots = await nextSlots();
                expect(slots).toEqual([new Date(`${start.replace(" ", "T")}Z`).toISOString(), next]);
            },
            TIME_LIMIT
        );
    });

    const [, night] = windows;

    test(
        "is not stored when the request is refused",
        async () => {
            setSystemTime(night.now);
            await request("addMaintenance", { ...night.values, timeRange: [time(10), time(11)] });
            const before = await stored();
            await refuseCommit();
            const refused = { ...night.values, title: "Refused" };
            expect(await request("editMaintenance", { ...refused, id: 1 })).toMatchObject({ ok: false });
            expect(await request("addMaintenance", refused)).toMatchObject({ ok: false });
            expect(await stored()).toEqual(before);
            expect(maintenances()).toHaveLength(1);
            expect(maintenances()[0].last_start_date ?? null).toBeNull();
        },
        TIME_LIMIT
    );

    test(
        "is stored once when the server starts several times",
        async () => {
            setSystemTime(night.now);
            await request("addMaintenance", { ...night.values, active: false });
            await setLast(night.last);
            await store.exec("UPDATE maintenance SET active = 1");
            await store.exec("CREATE TABLE writes (start TEXT)");
            await store.exec(`CREATE TRIGGER log_writes AFTER UPDATE ON maintenance
                BEGIN INSERT INTO writes VALUES (NEW.last_start_date); END`);
            for (const minutes of [0, 5, 10]) {
                setSystemTime(new Date(night.now.getTime() + minutes * 60_000));
                await restart();
                expect(await maintenances()[0].getStatus(server)).toBe("under-maintenance");
            }
            expect(await answer(store.getCol("SELECT start FROM writes"))).toEqual([night.start]);
        },
        TIME_LIMIT
    );
});
