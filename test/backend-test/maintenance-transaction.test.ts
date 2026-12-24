import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import dayjs from "dayjs";
import * as Effect from "effect/Effect";
import timezone from "@/modules/dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultAppConfig } from "@/../test/app-config";
import Maintenance from "@/server/model/maintenance";
import { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { dataPathsIn } from "@/server/services/data-directory";
import { makeRepositories } from "@/../test/repositories";
import { makeSettings } from "@/../test/settings";
import { MaintenanceRepository } from "@/server/repositories/maintenances";
import { maintenanceSocketHandler } from "@/server/socket-handlers/maintenance-socket-handler";
import { toSqliteError } from "@/server/services/sqlite";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";

dayjs.extend(utc);
dayjs.extend(timezone);

// Bug #286 blocked the database for good, so a regression must fail the test instead of stopping the gate.
const TIME_LIMIT = 5000;
const REPLY_LIMIT = 2000;

type Socket = Parameters<typeof maintenanceSocketHandler>[0];
type Handler = Parameters<Socket["on"]>[1];

/** Calls a handler as the socket does, with whatever a client sends. */
const call: (handler: Handler, socket: undefined, args: Array<unknown>) => Promise<void> = Reflect.apply;
const dispatch = async (event: string, ...args: Array<unknown>) => {
    const handler = handlers.get(event);
    return handler && call(handler, undefined, args);
};

let directory: string;
let store: SQLiteStore;
let settings: ReturnType<typeof makeSettings>;
let repositories: ReturnType<typeof makeRepositories>;
let server: IgloMonitorServer;
let handlers: Map<string, Handler>;
let socket: Socket;
let publishedTo: Array<number | null>;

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
    settings = makeSettings(store);
    repositories = makeRepositories(store);
    server = new IgloMonitorServer(store, settings, defaultAppConfig, dataPathsIn(directory), () => {}, repositories);
    publishedTo = [];
    server.sendMaintenanceList = async ({ userID }: Pick<Socket, "userID">) => {
        publishedTo.push(userID);
        return {};
    };
    server.sendMaintenanceListByUserID = announce;
    handlers = new Map();
    socket = { userID: 1, on: (event, handler) => handlers.set(event, handler) };
    maintenanceSocketHandler(socket, repositories, server);
});

afterEach(async () => {
    setSystemTime();
    for (const started of maintenances()) {
        started.stop();
    }
    await settings.dispose();
    await answer(repositories.dispose());
    // After a deadlock, closing would wait for the open transaction too.
    await answer(store.close());
    fs.rmSync(directory, { recursive: true, force: true });
});

const maintenances = (): Array<Maintenance> => Object.values(server.maintenanceList);

const answer = (promise: Promise<unknown>) => Promise.race([promise, Bun.sleep(REPLY_LIMIT).then(() => "no answer")]);

const request = (event: string, input: Input) =>
    answer(
        new Promise((resolve, reject) => {
            dispatch(event, input, { monitors: [] }, resolve).catch(reject);
        })
    );

const stored = () => answer(store.getAll("SELECT * FROM maintenance"));

/** What the cache cleaner does one to two minutes after the last read. */
const expireSettings = () => settings.clearCache();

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

type Input = Omit<typeof maintenance, "dateRange"> & {
    dateRange: Array<string | null>;
    strategy: string;
    id?: number;
};

const strategies = ["manual", "single", "cron", "recurring-interval", "recurring-weekday", "recurring-day-of-month"];

test.each(strategies)(
    "adding a %s maintenance works when the server timezone is not cached",
    async (strategy) => {
        await expireSettings();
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
        await expireSettings();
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
const act = (event: "resumeMaintenance" | "pauseMaintenance" | "deleteMaintenance") =>
    answer(
        new Promise((resolve, reject) => {
            dispatch(event, 1, resolve).catch(reject);
        })
    );
const resume = () => act("resumeMaintenance");
/** Sends the requests while another transaction is open. The account of the socket changes before that one ends. */
const behindTransactionAs = async (account: number | null, requests: Array<() => ReturnType<typeof request>>) => {
    const transaction = await store.begin();
    const replies = requests.map((send) => send());
    await Bun.sleep(5);
    socket.userID = account;
    await transaction.rollback();
    return Promise.all(replies);
};
const behindTransaction = (...requests: Array<() => ReturnType<typeof request>>) => behindTransactionAs(1, requests);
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

    test.each(Object.entries(paths))(
        "is not stored by %s before the date range begins",
        async (_name, open) => {
            // 22:30 on 19 January in New York. The window opened at 22:00, and the range begins at 22:45.
            setSystemTime(new Date("2027-01-20T03:30:00Z"));
            const last = "2027-01-17 03:00:00";
            await open(
                {
                    ...interval,
                    intervalDay: 3,
                    timezoneOption: "America/New_York",
                    dateRange: ["2027-01-19 22:45:00", null],
                    timeRange: [time(22), time(23)],
                },
                last
            );
            expect(await maintenances()[0].getStatus(server)).toBe("scheduled");
            expect(await starts()).toEqual([open === paths["an add"] ? null : last]);
            expect((await nextSlots()).at(-1)).toBe("2027-01-21T03:00:00.000Z");
        },
        TIME_LIMIT
    );

    const [, night] = windows;

    test(
        "is not stored when a resume is refused, and a later resume opens the next window",
        async () => {
            setSystemTime(night.now);
            await request("addMaintenance", { ...night.values, active: false });
            await setLast(night.last);
            const before = await stored();
            await store.exec(`CREATE TRIGGER refuse_start BEFORE UPDATE ON maintenance
                WHEN NEW.last_start_date IS NOT OLD.last_start_date BEGIN SELECT RAISE(ABORT, 'refused'); END`);
            expect(await resume()).toMatchObject({ ok: false });
            expect(await stored()).toEqual(before);
            expect(maintenances()[0]).toMatchObject({ active: false, last_start_date: night.last });
            expect(await maintenances()[0].getStatus(server)).toBe("inactive");
            await store.exec("DROP TRIGGER refuse_start");
            setSystemTime(new Date("2027-01-20T22:30:00Z"));
            expect(await resume()).toMatchObject({ ok: true });
            expect(await maintenances()[0].getStatus(server)).toBe("under-maintenance");
            expect(await starts()).toEqual(["2027-01-20 22:00:00"]);
        },
        TIME_LIMIT
    );

    test(
        "survives a refused resume of a maintenance that already runs",
        async () => {
            setSystemTime(night.now);
            await request("addMaintenance", { ...night.values, title: "Refused" });
            const before = await stored();
            await refuseCommit();
            expect(await resume()).toMatchObject({ ok: false });
            expect(await stored()).toEqual(before);
            expect(await maintenances()[0].getStatus(server)).toBe("under-maintenance");
        },
        TIME_LIMIT
    );

    test(
        "stays when an edit of the hours follows a resume",
        async () => {
            setSystemTime(night.now);
            await request("addMaintenance", { ...night.values, active: false });
            await setLast(night.last);
            const other = { ...night.values, id: 1, timeRange: [time(10), time(11)] };
            const replies = await behindTransaction(resume, () => request("editMaintenance", other));
            expect(replies).toMatchObject([{ ok: true }, { ok: true }]);
            expect(await starts()).toEqual([night.start]);
            expect(maintenances()[0].last_start_date).toBe(night.start);
            expect(await nextSlots()).toEqual(["2027-01-22T10:00:00.000Z"]);
        },
        TIME_LIMIT
    );

    const actions = {
        edit: () => request("editMaintenance", { ...night.values, id: 1, title: "Edited" }),
        pause: () => act("pauseMaintenance"),
        resume,
        delete: () => act("deleteMaintenance"),
    };
    const names = ["edit", "pause", "resume", "delete"] as const;
    const pairs = names.flatMap((first) => names.map((second) => ({ first, second })));
    const accounts = [
        { login: "the same login", account: 1 },
        { login: "a logout", account: null },
        { login: "a login to another account", account: 2 },
    ];
    const matrix = pairs.flatMap((pair) =>
        [true, false].flatMap((active) => accounts.map((login) => ({ ...pair, active, ...login })))
    );

    test.each(matrix)(
        "agrees with the model and its job after $first and $second at once, if active was $active, with $login",
        async ({ first, second, active, account }) => {
            setSystemTime(night.now);
            await request("addMaintenance", { ...night.values, active });
            await setLast(night.last);
            const [original] = maintenances();
            publishedTo = [];
            const replies = await behindTransactionAs(account, [actions[first], actions[second]]);
            expect(replies).toMatchObject([{ ok: true }, { ok: first !== "delete" }]);
            expect(publishedTo).toEqual(first === "delete" ? [1] : [1, 1]);

            const rows = await store.getAll("SELECT * FROM maintenance");
            if (first === "delete" || second === "delete") {
                expect(rows).toEqual([]);
                expect(maintenances()).toEqual([]);
                expect(original.modelMeta).not.toHaveProperty("job");
                return;
            }
            const [running] = maintenances();
            const runs = second !== "pause";
            expect(rows).toEqual([{ ...running.export(), active: runs ? 1 : 0 }]);
            expect(Boolean(running.active)).toBe(runs);
            expect(await running.getStatus(server)).toBe(runs ? "under-maintenance" : "inactive");
            expect("job" in Object(running.modelMeta)).toBe(runs);
            expect(running.title).toBe(first === "edit" || second === "edit" ? "Edited" : "Window");
            expect(running === original || !("job" in Object(original.modelMeta))).toBe(true);
            if (runs) {
                expect(running.last_start_date).toBe(night.start);
            }
        },
        TIME_LIMIT
    );

    test.each([...names])(
        "keeps the running maintenance if %s finds no row",
        async (name) => {
            setSystemTime(night.now);
            await request("addMaintenance", night.values);
            await store.exec("DELETE FROM maintenance");
            const before = maintenances();
            expect(await actions[name]()).toMatchObject({ ok: false, msg: "Maintenance not found" });
            expect(maintenances()).toEqual(before);
            expect(await before[0].getStatus(server)).toBe("under-maintenance");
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

test(
    "the job of a replaced maintenance does not write",
    async () => {
        const everySecond = { ...maintenance, strategy: "cron", cron: "* * * * * *", durationMinutes: 1 };
        await request("addMaintenance", { ...everySecond, active: false });
        const edit = (values: Partial<typeof everySecond>) =>
            request("editMaintenance", { ...everySecond, id: 1, ...values });
        await behindTransaction(
            () => edit({ title: "First" }),
            () => edit({ title: "Second", cron: "0 0 1 1 *" })
        );
        const [before] = await store.getAll("SELECT * FROM maintenance");
        expect(before).toMatchObject({ title: "Second", cron: "0 0 1 1 *" });
        await Bun.sleep(1200);
        expect(await stored()).toEqual([before]);
        expect(maintenances()[0]).toMatchObject({ title: "Second", cron: "0 0 1 1 *" });
    },
    TIME_LIMIT
);

test(
    "a start that the job stores after an edit keeps the edit",
    async () => {
        const everySecond = { ...maintenance, strategy: "cron", cron: "* * * * * *", durationMinutes: 1 };
        await request("addMaintenance", everySecond);
        const transaction = await store.begin();
        const reply = request("editMaintenance", { ...everySecond, id: 1, title: "Edited", cron: "0 0 1 1 *" });
        await Bun.sleep(1200);
        const [{ last_start_date: start }] = maintenances();
        await transaction.rollback();
        expect(await reply).toMatchObject({ ok: true });
        expect(start).toBeString();
        expect(await stored()).toMatchObject([{ title: "Edited", cron: "0 0 1 1 *", last_start_date: start }]);
        expect(maintenances()[0]).toMatchObject({ title: "Edited", last_start_date: start });
    },
    TIME_LIMIT
);

test(
    "a start that the job stores while an edit is about to be written survives the edit",
    async () => {
        setSystemTime(new Date("2027-01-19T22:30:00Z"));
        // Its window opened at 22:00, and the edited one opened before that.
        const evening = { ...maintenance, strategy: "recurring-interval", timezoneOption: "UTC" };
        await request("addMaintenance", { ...evening, timeRange: [time(22), time(23)] });
        const newer = "2027-01-19 22:29:59";
        const repository = await repositories.runPromise(MaintenanceRepository);
        const write = spyOn(repository, "change").mockImplementationOnce((id, values, monitorIDs) => {
            maintenances()[0].last_start_date = newer;
            return Effect.andThen(
                repository.saveStart(id, { last_start_date: newer }),
                repository.change(id, values, monitorIDs)
            );
        });
        const edited = { ...evening, id: 1, title: "Edited", timeRange: [time(10), time(11)] };
        expect(await request("editMaintenance", edited)).toMatchObject({ ok: true });
        expect(write).toHaveBeenCalled();
        expect(await stored()).toMatchObject([{ title: "Edited", last_start_date: newer }]);
        expect(maintenances()[0]).toMatchObject({ title: "Edited", last_start_date: newer });
    },
    TIME_LIMIT
);

test(
    "the jobs of a refused edit do not run",
    async () => {
        await request("addMaintenance", { ...maintenance, strategy: "manual" });
        const before = await stored();
        await refuseCommit();
        const everySecond = { ...maintenance, strategy: "cron", cron: "* * * * * *", durationMinutes: 1 };
        expect(await request("editMaintenance", { ...everySecond, id: 1, title: "Refused" })).toMatchObject({
            ok: false,
        });
        await Bun.sleep(1200);
        expect(await stored()).toEqual(before);
    },
    TIME_LIMIT
);

test("a stored pattern that is refused names its reason in the list, and the other maintenances start", async () => {
    for (const [id, title, cron] of [
        [1, "Refused", "0 3 5L * *"],
        [2, "Valid", "0 3 5,L * *"],
    ]) {
        await store.exec(
            `INSERT INTO maintenance (id, title, description, user_id, active, strategy, weekdays, days_of_month, cron, timezone, duration)
            VALUES (?, ?, '', 1, 1, 'cron', '[]', '[]', ?, 'UTC', 3600)`,
            [id, title, cron]
        );
    }
    await restart();
    const [refused, valid] = Object.values(await server.getMaintenanceJSONList(1));
    expect(refused).toMatchObject({ status: "unknown", startError: expect.stringContaining("5L"), timeslotList: [] });
    expect(valid).toMatchObject({ status: "scheduled", timeslotList: [expect.any(Object)] });
    expect(valid).not.toHaveProperty("startError");

    await act("pauseMaintenance");
    expect(Object.values(await server.getMaintenanceJSONList(1))[0]).not.toHaveProperty("startError");
});

/** Opens at 10:30 in the timezone that the maintenance has. */
const morning = { ...maintenance, strategy: "recurring-interval", timeRange: [{ hours: 10, minutes: 30 }, time(12)] };

const nextStarts = async () => {
    const starts: Array<string | null> = [];
    for (const model of maintenances()) {
        const { timeslotList }: { timeslotList: Array<{ startDate: string }> } = await model.toJSON(server);
        starts.push(timeslotList[0]?.startDate.slice(11, 16) ?? null);
    }
    return starts;
};

describe("a new timezone of the server", () => {
    // 9:00 in Tokyo and 5:30 in Kolkata, so no window is open.
    beforeEach(() => setSystemTime(new Date("2026-12-24T00:00:00Z")));

    test("starts only the maintenances again that use it", async () => {
        await request("addMaintenance", morning);
        await request("addMaintenance", { ...morning, timezoneOption: "UTC" });
        await request("addMaintenance", { ...morning, active: false });
        await request("addMaintenance", morning);
        await store.exec("UPDATE maintenance SET timezone = 'Mars/Base' WHERE id = 4");
        maintenances()[3].timezone = "Mars/Base";
        expect(await nextStarts()).toEqual(["01:30", "10:30", null, "01:30"]);

        const runs = maintenances().map((model) => spyOn(model, "run"));
        const owners: Array<number> = [];
        server.sendMaintenanceListByUserID = async (userID: number) => {
            owners.push(userID);
            return {};
        };
        await answer(server.setTimezone("Asia/Kolkata"));
        expect(await nextStarts()).toEqual(["05:00", "10:30", null, "05:00"]);
        await answer(server.setTimezone("Asia/Kolkata"));
        expect(runs.map((run) => run.mock.calls.length)).toEqual([1, 0, 0, 1]);
        expect(owners).toEqual([1]);
    });

    test("reaches the others if one cannot start and nothing can be stored", async () => {
        for (let count = 0; count < 3; count++) {
            await request("addMaintenance", morning);
        }
        // 11:00 in Kolkata, so every window opens and its start has to be stored.
        setSystemTime(new Date("2026-12-24T05:30:00Z"));
        await settings.set("serverTimezone", "Asia/Kolkata", "general");
        spyOn(maintenances()[0], "run").mockRejectedValue(new Error("cannot start"));
        const stored = await repositories.runPromise(MaintenanceRepository);
        const save = spyOn(stored, "saveStart").mockReturnValue(Effect.fail(toSqliteError(new Error("disk full"))));
        expect(await answer(server.applyTimezoneChange())).toEqual(new Set([1]));
        expect(save).toHaveBeenCalledTimes(2);
        const open = await Promise.all(maintenances().map(async (model) => model.isUnderMaintenance(server)));
        expect(open).toEqual([false, true, true]);
    });

    // A guard for the queue: without a restart at all they would read the new timezone here too.
    test("reaches a maintenance that is added or edited at the same moment", async () => {
        await request("addMaintenance", morning);
        const [edited, ...added] = await Promise.all([
            request("editMaintenance", { ...morning, id: 1, title: "Edited" }),
            request("addMaintenance", morning),
            request("addMaintenance", morning),
            answer(server.setTimezone("Asia/Kolkata")),
        ]);
        expect([edited, ...added.slice(0, 2)]).toMatchObject([{ ok: true }, { ok: true }, { ok: true }]);
        expect(await nextStarts()).toEqual(["05:00", "05:00", "05:00"]);
    });

    // An add starts the maintenance twice: once to check it, and once with its ID.
    test.each([1, 2])("does not miss a maintenance whose start %i came before the change", async (start) => {
        let starts = 0;
        const { stop } = Maintenance.prototype;
        // Every start stops the earlier jobs first, and the check also stops its own.
        using _stops = spyOn(Maintenance.prototype, "stop").mockImplementation(function count(this: Maintenance) {
            starts++;
            stop.call(this);
        });
        let change: Promise<void> | undefined;
        server.getTimezone = async () => {
            if (change !== undefined) {
                return "Asia/Kolkata";
            }
            if (starts < 2 * start - 1) {
                return "Asia/Tokyo";
            }
            change = server.setTimezone("Asia/Kolkata");
            await change;
            return "Asia/Tokyo";
        };
        await request("addMaintenance", morning);
        expect(await nextStarts()).toEqual(["05:00"]);
    });

    test("ends with the stored one if two changes meet", async () => {
        await request("addMaintenance", morning);
        await answer(Promise.all([server.setTimezone("Asia/Kolkata"), server.setTimezone("Asia/Kathmandu")]));
        const starts = new Map([
            ["Asia/Kolkata", "05:00"],
            ["Asia/Kathmandu", "04:45"],
        ]);
        expect(await nextStarts()).toEqual([starts.get(await server.getTimezone()) ?? "no change"]);
    });

    test("opens and closes a window, and stores only its start", async () => {
        // 11:00 in Kolkata, 14:30 in Tokyo.
        setSystemTime(new Date("2026-12-24T05:30:00Z"));
        await request("addMaintenance", morning);
        await store.exec("UPDATE maintenance SET title = 'Changed elsewhere'");
        await answer(server.setTimezone("Asia/Kolkata"));
        expect(await maintenances()[0].isUnderMaintenance(server)).toBe(true);
        expect(await store.getRow("SELECT title, last_start_date FROM maintenance")).toEqual({
            title: "Changed elsewhere",
            last_start_date: "2026-12-24 05:00:00",
        });
        await answer(server.setTimezone("Asia/Tokyo"));
        expect(await maintenances()[0].isUnderMaintenance(server)).toBe(false);
    });
});
