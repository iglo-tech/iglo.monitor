import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import dayjs from "dayjs";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import timezone from "@/modules/dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultAppConfig } from "@/../test/app-config";
import { Maintenance } from "@/server/maintenance/maintenance";
import { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { log } from "@/server/logger";
import { dataPathsIn } from "@/server/services/data-directory";
import { makeRepositories } from "@/../test/repositories";
import { makeSettings } from "@/../test/settings";
import { MaintenanceRepository } from "@/server/repositories/maintenances";
import { maintenanceSocketHandler } from "@/server/socket-handlers/maintenance-socket-handler";
import { Maintenances } from "@/server/services/maintenances";
import { toSqliteError } from "@/server/services/sqlite";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";

dayjs.extend(utc);
dayjs.extend(timezone);

// Bug #286 blocked the database for good, so a regression must fail the test instead of stopping the gate.
const TIME_LIMIT = 5000;
const REPLY_LIMIT = 2000;

type SessionSocket = Parameters<typeof maintenanceSocketHandler>[0];
type Socket = Pick<SessionSocket, "on"> & { userID: number | null };
type Handler = Parameters<SessionSocket["on"]>[1];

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
let service: Maintenances["Service"];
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
    repositories = makeRepositories(store, () => server);
    service = await repositories.runPromise(Maintenances);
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
    await answer(repositories.dispose());
    await settings.dispose();
    // After a deadlock, closing would wait for the open transaction too.
    await answer(store.close());
    fs.rmSync(directory, { recursive: true, force: true });
});

/** Those of the first account, by ID. No test adds more than nine. */
const maintenances = (): Array<Maintenance> =>
    Array.from({ length: 9 }, (_, index) => Effect.runSync(Effect.option(service.find(1, index + 1)))).flatMap(
        Option.toArray
    );
const readZone = () => server.getTimezone();

const answer = (promise: Promise<unknown>) => Promise.race([promise, Bun.sleep(REPLY_LIMIT).then(() => "no answer")]);

const send = (event: string, input: Input, ...relations: Array<{ monitors: Array<{ id: number }> }>) =>
    answer(
        new Promise((resolve, reject) => {
            dispatch(event, input, ...relations, resolve).catch(reject);
        })
    );
const request = (event: string, input: Input) => send(event, input, { monitors: [] });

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
    const { timeslotList } = maintenances()[0].toJSON(await readZone());
    return timeslotList.map(({ startDate }) => String(startDate));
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
    await repositories.runPromise(service.unload);
    await server.loadMaintenanceList();
};

test("an edit keeps the monitors unless it names them", async () => {
    await store.exec("INSERT INTO monitor (id, name, user_id, type) VALUES (1, 'Monitor', 1, 'manual')");
    const monitors = () => answer(store.getAll("SELECT maintenance_id, monitor_id FROM monitor_maintenance"));
    const window = { ...maintenance, strategy: "manual" };
    const edited = { ...window, id: 1, title: "Edited" };

    expect(await send("addMaintenance", window, { monitors: [{ id: 1 }] })).toMatchObject({ ok: true });
    expect(await send("editMaintenance", edited)).toMatchObject({ ok: true });
    expect(await stored()).toMatchObject([{ title: "Edited" }]);
    expect(await monitors()).toEqual([{ maintenance_id: 1, monitor_id: 1 }]);
    expect(await send("editMaintenance", edited, { monitors: [] })).toMatchObject({ ok: true });
    expect(await monitors()).toEqual([]);
});

test("a server start completes the row of an old version whose window is open", async () => {
    setSystemTime(new Date("2027-01-19T22:30:00Z"));
    const evening = {
        ...maintenance,
        strategy: "recurring-interval",
        timezoneOption: "UTC",
        timeRange: [time(22), time(23)],
    };
    await request("addMaintenance", evening);
    await store.exec("UPDATE maintenance SET cron = NULL, timezone = NULL, duration = NULL, last_start_date = NULL");
    await settings.set("serverTimezone", "UTC", "general");
    await restart();
    expect(await stored()).toMatchObject([
        { cron: "0 22  * * *", timezone: "UTC", duration: 3600, last_start_date: "2027-01-19 22:00:00" },
    ]);
});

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
                expect(maintenances()[0].getStatus(await readZone())).toBe("under-maintenance");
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
            expect(maintenances()[0].getStatus(await readZone())).toBe("scheduled");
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
            expect(maintenances()[0].getStatus(await readZone())).toBe("inactive");
            await store.exec("DROP TRIGGER refuse_start");
            setSystemTime(new Date("2027-01-20T22:30:00Z"));
            expect(await resume()).toMatchObject({ ok: true });
            expect(maintenances()[0].getStatus(await readZone())).toBe("under-maintenance");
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
            expect(maintenances()[0].getStatus(await readZone())).toBe("under-maintenance");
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
            expect(running.getStatus(await readZone())).toBe(runs ? "under-maintenance" : "inactive");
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
            expect(before[0].getStatus(await readZone())).toBe("under-maintenance");
        },
        TIME_LIMIT
    );

    test(
        "is not found by another account, which can neither read nor change it",
        async () => {
            setSystemTime(night.now);
            await store.exec("INSERT INTO monitor (id, name, user_id) VALUES (1, 'Watched', 1)");
            await send("addMaintenance", night.values, { monitors: [{ id: 1 }] });
            const row = await stored();
            const attempts = [
                service.find(2, 1),
                service.show(2, 1),
                service.edit(2, 1, { ...night.values, title: "Edited" }, null),
                service.pause(2, 1),
                service.resume(2, 1),
                service.remove(2, 1),
                service.replaceMonitors(2, 1, []),
            ];
            const refusals = await Promise.all(attempts.map((attempt) => Effect.runPromise(Effect.result(attempt))));
            expect(
                refusals.map((refusal) => (Result.isFailure(refusal) ? refusal.failure.message : "allowed"))
            ).toEqual(attempts.map(() => "Maintenance not found"));
            expect(await stored()).toEqual(row);
            expect(await store.getAll("SELECT monitor_id FROM monitor_maintenance")).toEqual([{ monitor_id: 1 }]);
            expect(maintenances()[0].getStatus(await readZone())).toBe("under-maintenance");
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
                expect(maintenances()[0].getStatus(await readZone())).toBe("under-maintenance");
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

test.each([
    ["has no open window", time(10), time(11)],
    ["finds a window that opened before that start", { hours: 22, minutes: 15 }, time(23)],
])(
    "a start that the job stores while an edit is about to be written survives if the edit %s",
    async (_name, from, to) => {
        setSystemTime(new Date("2027-01-19T22:30:00Z"));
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
        const edited = { ...evening, id: 1, title: "Edited", timeRange: [from, to] };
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

const refuse = (change: "INSERT" | "UPDATE") =>
    store.exec(`CREATE TRIGGER refuse BEFORE ${change} ON maintenance BEGIN SELECT RAISE(ABORT, 'refused'); END`);

describe("the log", () => {
    const daily = { ...maintenance, strategy: "recurring-interval" };
    const pattern = "Generate cron for maintenance id: 1";
    const opening = "Maintenance id: 1 is under maintenance now";
    let info: ReturnType<typeof spyOn<typeof log, "info">>;
    let debug: ReturnType<typeof spyOn<typeof log, "debug">>;
    let error: ReturnType<typeof spyOn<typeof log, "error">>;
    const lines = () => info.mock.calls.map(([, text]) => text);

    beforeEach(() => {
        // The window is closed from 00:00 to 01:00 in Tokyo, the timezone of this server.
        setSystemTime(new Date("2027-01-19T03:00:00Z"));
        info = spyOn(log, "info");
        debug = spyOn(log, "debug");
        error = spyOn(log, "error");
    });
    afterEach(() => {
        const all = [info, debug, error].flatMap(({ mock }) => mock.calls.map(([, text]) => String(text)));
        for (const spy of [info, debug, error]) {
            spy.mockRestore();
        }
        expect(all.filter((text) => text.includes("undefined"))).toEqual([]);
    });

    test("names a new maintenance once it is stored", async () => {
        expect(await request("addMaintenance", daily)).toMatchObject({ ok: true, maintenanceID: 1 });
        expect(lines()).toEqual([pattern, opening]);
    });

    test("names a new single maintenance", async () => {
        expect(await request("addMaintenance", { ...daily, strategy: "single" })).toMatchObject({ ok: true });
        expect(lines()).toEqual([pattern]);
    });

    test("mentions the window of a single maintenance when its timer opens it", async () => {
        setSystemTime(new Date("2027-01-19T10:00:00Z"));
        const later = {
            strategy: "single",
            timezoneOption: "UTC",
            dateRange: ["2027-01-19 11:00:00", "2027-01-19 12:00:00"],
        };
        await request("addMaintenance", { ...maintenance, ...later });
        expect(lines()).toEqual([pattern]);
        await maintenances()[0].modelMeta.job?.trigger();
        expect(lines()).toEqual([pattern, opening]);
    });

    test("does not mention the window of a refused new maintenance", async () => {
        await refuse("INSERT");
        expect(await request("addMaintenance", daily)).toMatchObject({ ok: false });
        expect(debug).toHaveBeenCalledWith("maintenance", expect.stringMatching(/^Maintenance id: new /));
        expect(lines()).toEqual([]);
    });

    test("mentions the window of an edit and a resume only if they are stored", async () => {
        await request("addMaintenance", daily);
        await act("pauseMaintenance");
        info.mockClear();
        await refuse("UPDATE");
        expect(await request("editMaintenance", { ...daily, id: 1 })).toMatchObject({ ok: false });
        expect(await act("resumeMaintenance")).toMatchObject({ ok: false });
        expect(lines()).toEqual([]);

        await store.exec("DROP TRIGGER refuse");
        expect(await request("editMaintenance", { ...daily, id: 1 })).toMatchObject({ ok: true });
        expect(lines()).toEqual([pattern, opening]);
        await act("pauseMaintenance");
        info.mockClear();
        expect(await act("resumeMaintenance")).toMatchObject({ ok: true });
        expect(lines()).toEqual([opening]);
    });
});

/** Waits until the jobs that are due within the next moments have run. */
const passMoment = async () => {
    setSystemTime(new Date(Date.now() + 200));
    await Bun.sleep(250);
};
/** Lets a moment pass after the start of the draft, and before it is stored. */
const passDuring = async (method: "add" | "change", next = () => {}) => {
    const pass = Effect.andThen(Effect.promise(passMoment), Effect.sync(next));
    const repository = await repositories.runPromise(MaintenanceRepository);
    return method === "add"
        ? spyOn(repository, "add").mockImplementationOnce((...args) => Effect.andThen(pass, repository.add(...args)))
        : spyOn(repository, "change").mockImplementationOnce((...args) =>
              Effect.andThen(pass, repository.change(...args))
          );
};
const refuseStart = () =>
    store.exec(`CREATE TRIGGER refuse_start BEFORE UPDATE OF last_start_date ON maintenance
        BEGIN SELECT RAISE(ABORT, 'refused'); END`);
const status = async () => maintenances()[0].getStatus(await readZone());

const jobOf = (model: Maintenance) => ({ job: model.modelMeta.job });

describe("a job that is due before its maintenance is stored", () => {
    const evening = {
        ...maintenance,
        strategy: "recurring-interval",
        timezoneOption: "UTC",
        timeRange: [time(22), time(23)],
    };
    const beforeStart = "2027-01-19T21:59:59.900Z";
    const beforeEnd = "2027-01-19T22:59:59.900Z";

    test("opens the window of a new maintenance, and stores its start", async () => {
        setSystemTime(new Date(beforeStart));
        const write = await passDuring("add");
        const published = spyOn(server, "sendMaintenanceListByUserID");
        using info = spyOn(log, "info");
        expect(await request("addMaintenance", evening)).toMatchObject({ ok: true, maintenanceID: 1 });
        expect(info.mock.calls.filter(([, text]) => String(text).includes("under maintenance"))).toEqual([
            ["maintenance", "Maintenance id: 1 is under maintenance now"],
        ]);
        expect(write).toHaveBeenCalled();
        expect(published).not.toHaveBeenCalled();
        expect(await status()).toBe("under-maintenance");
        expect(await starts()).toEqual(["2027-01-19 22:00:00"]);
    });

    test("leaves a new maintenance in the list if its start cannot be stored", async () => {
        setSystemTime(new Date(beforeStart));
        await refuseStart();
        const write = await passDuring("add");
        expect(await request("addMaintenance", evening)).toMatchObject({ ok: true, maintenanceID: 1 });
        expect(write).toHaveBeenCalled();
        expect(await stored()).toMatchObject([{ id: 1, last_start_date: null }]);
        expect(await status()).toBe("under-maintenance");
        expect(await act("deleteMaintenance")).toMatchObject({ ok: true });
        expect(await stored()).toEqual([]);
        expect(maintenances()).toEqual([]);
    });

    /** The second start of the maintenance waits while it stores the start of the window. */
    const addSlowly = async (change: () => Promise<void>) => {
        setSystemTime(new Date(beforeStart));
        await settings.set("serverTimezone", "UTC", "general");
        const saving = Promise.withResolvers<void>();
        const writable = Promise.withResolvers<void>();
        await passDuring("add");
        const repository = await repositories.runPromise(MaintenanceRepository);
        spyOn(repository, "saveStart").mockImplementationOnce((...args) =>
            Effect.andThen(
                Effect.promise(async () => {
                    saving.resolve();
                    await writable.promise;
                }),
                repository.saveStart(...args)
            )
        );
        const added = request("addMaintenance", { ...evening, timezoneOption: "SAME_AS_SERVER" });
        expect(await answer(saving.promise)).toBeUndefined();
        const [model] = maintenances();
        const restarted = spyOn(model, "start");
        const changed = change();
        await Bun.sleep(20);
        expect(restarted).not.toHaveBeenCalled();
        expect(maintenances()).toEqual([model]);
        writable.resolve();
        expect(await added).toMatchObject({ ok: true });
        await changed;
        return model;
    };

    describe("of a new one, which starts again after the write", () => {
        test("leaves no job behind when it is deleted meanwhile", async () => {
            const model = await addSlowly(async () => {
                expect(await act("deleteMaintenance")).toMatchObject({ ok: true });
            });
            expect(maintenances()).toEqual([]);
            expect(jobOf(model)).toEqual({ job: undefined });
        });

        test("leaves no old job behind when it is edited meanwhile", async () => {
            const model = await addSlowly(async () => {
                const edited = { ...evening, id: 1, title: "Edited" };
                expect(await request("editMaintenance", edited)).toMatchObject({ ok: true });
            });
            expect(maintenances()).toMatchObject([{ title: "Edited" }]);
            expect(jobOf(model)).toEqual({ job: undefined });
            expect(await status()).toBe("under-maintenance");
        });

        test("follows a timezone that changes meanwhile", async () => {
            const model = await addSlowly(() => server.setTimezone("Asia/Kolkata"));
            expect(maintenances()).toEqual([model]);
            expect(await status()).toBe("scheduled");
            // 22:00 in Kolkata
            expect(await nextSlots()).toEqual(["2027-01-20T16:30:00.000Z"]);
        });
    });

    test.each([
        ["start", beforeStart, "under-maintenance"],
        ["end", beforeEnd, "scheduled"],
    ])("reaches the %s of a window without reading the timezone again", async (_name, now, after) => {
        setSystemTime(new Date(now));
        await settings.set("serverTimezone", "UTC", "general");
        const readTimezone = spyOn(server, "getTimezone");
        const write = await passDuring("add", () => {
            readTimezone.mockRejectedValue(new Error("unreadable"));
        });
        const reply = await request("addMaintenance", { ...evening, timezoneOption: "SAME_AS_SERVER" });
        readTimezone.mockRestore();
        expect(write).toHaveBeenCalled();
        expect(reply).toMatchObject({ ok: true, maintenanceID: 1 });
        expect(await status()).toBe(after);
        expect(maintenances()[0].modelMeta.job).toBeDefined();
    });

    describe.each([
        ["the start of an interval", beforeStart, "under-maintenance", evening],
        ["the end of an interval", beforeEnd, "scheduled", evening],
        [
            "the start of a cron window",
            beforeStart,
            "under-maintenance",
            { ...evening, strategy: "cron", cron: "0 22 * * *", durationMinutes: 60 },
        ],
        [
            "the start of a single window",
            beforeStart,
            "under-maintenance",
            { ...evening, strategy: "single", dateRange: ["2027-01-19 22:00:00", "2027-01-19 23:00:00"] },
        ],
        [
            "the end of a single window",
            beforeEnd,
            "ended",
            { ...evening, strategy: "single", dateRange: ["2027-01-19 22:00:00", "2027-01-19 23:00:00"] },
        ],
    ])("at %s", (_name, now, after, values) => {
        test("takes effect after a resume", async () => {
            setSystemTime(new Date(now));
            await request("addMaintenance", { ...values, active: false });
            const write = await passDuring("change");
            const published = spyOn(server, "sendMaintenanceListByUserID");
            expect(await resume()).toMatchObject({ ok: true });
            expect(write).toHaveBeenCalled();
            expect(published).not.toHaveBeenCalled();
            expect(await status()).toBe(after);
        });

        test("does nothing if the resume is refused", async () => {
            setSystemTime(new Date(now));
            await request("addMaintenance", { ...values, active: false, title: "Refused" });
            const [running] = maintenances();
            const before = await stored();
            await refuseCommit();
            const write = await passDuring("change");
            const published = spyOn(server, "sendMaintenanceListByUserID");
            expect(await resume()).toMatchObject({ ok: false });
            expect(write).toHaveBeenCalled();
            await passMoment();
            expect(published).not.toHaveBeenCalled();
            expect(await stored()).toEqual(before);
            expect(maintenances()).toEqual([running]);
        });
    });
});

test("a new maintenance that is refused leaves no job behind", async () => {
    await refuseCommit();
    const drafts: Array<Maintenance> = [];
    using _hold = spyOn(Maintenance.prototype, "hold").mockImplementation(function hold(this: Maintenance) {
        drafts.push(this);
    });
    const input = { ...maintenance, strategy: "cron", title: "Refused" };
    expect(await request("addMaintenance", input)).toMatchObject({ ok: false });
    expect(drafts).toHaveLength(1);
    const [draft] = drafts;
    expect(jobOf(draft)).toEqual({ job: undefined });
    expect(draft.modelMeta).not.toHaveProperty("durationTimeout");
});

test("a new maintenance is refused if the timezone cannot be read", async () => {
    server.getTimezone = async () => {
        throw new Error("unreadable");
    };
    expect(await request("addMaintenance", { ...maintenance, strategy: "cron" })).toEqual({
        ok: false,
        msg: "unreadable",
    });
    expect(await stored()).toEqual([]);
    expect(maintenances()).toEqual([]);
});

test("a new maintenance stays if the timezone cannot be read after it is stored", async () => {
    let isStored = false;
    server.getTimezone = async () => {
        if (isStored) {
            throw new Error("unreadable");
        }
        return "Asia/Tokyo";
    };
    const repository = await repositories.runPromise(MaintenanceRepository);
    spyOn(repository, "add").mockImplementationOnce((...args) =>
        Effect.map(repository.add(...args), (id) => {
            isStored = true;
            return id;
        })
    );
    expect(await request("addMaintenance", { ...maintenance, strategy: "cron" })).toMatchObject({ ok: true });
    expect(isStored).toBe(true);
    isStored = false;
    expect(maintenances()).toHaveLength(1);
    expect(maintenances()[0].getStatus(await readZone())).toBe("under-maintenance");
    expect(await act("deleteMaintenance")).toMatchObject({ ok: true });
});

test.each(["2027-01-20T00:00:02Z", "2027-01-20T00:30:00Z"])(
    "a job that runs after midnight, at %s, stores the start of its window",
    async (now) => {
        setSystemTime(new Date("2027-01-19T12:00:00Z"));
        const night = {
            ...maintenance,
            strategy: "recurring-interval",
            intervalDay: 2,
            timezoneOption: "UTC",
            timeRange: [time(23), time(1)],
        };
        await request("addMaintenance", night);
        setSystemTime(new Date(now));
        await maintenances()[0].modelMeta.job?.trigger();
        expect(await status()).toBe("under-maintenance");
        expect(await starts()).toEqual(["2027-01-19 23:00:00"]);
        expect(await nextSlots()).toEqual(["2027-01-19T23:00:00.000Z", "2027-01-21T23:00:00.000Z"]);
    }
);

describe("a job with nothing left of its window opens and stores nothing", () => {
    const evening = {
        ...maintenance,
        strategy: "recurring-interval",
        timeRange: [time(10), { hours: 10, minutes: 1 }],
    };
    const beforeWindow = new Date("2027-01-19T09:00:00Z");
    beforeEach(() => settings.set("serverTimezone", "UTC", "general"));

    test("because the window ends while the job reads the timezone", async () => {
        setSystemTime(beforeWindow);
        await request("addMaintenance", evening);
        setSystemTime(new Date("2027-01-19T10:00:59.900Z"));
        const slowRead = spyOn(server, "getTimezone").mockImplementationOnce(async () => {
            setSystemTime(new Date("2027-01-19T10:01:00.100Z"));
            return "UTC";
        });
        await maintenances()[0].modelMeta.job?.trigger();
        expect(slowRead).toHaveBeenCalledTimes(1);
        slowRead.mockRestore();
        expect(await status()).toBe("scheduled");
        expect(await starts()).toEqual([null]);
    });

    test("because the date range ends now", async () => {
        setSystemTime(beforeWindow);
        await request("addMaintenance", { ...evening, dateRange: [null, "2027-01-19 10:00:30"] });
        setSystemTime(new Date("2027-01-19T10:00:30Z"));
        await maintenances()[0].modelMeta.job?.trigger();
        expect(await status()).toBe("scheduled");
        expect(await starts()).toEqual([null]);
    });
});

test("a window does not open if its job cannot read the timezone", async () => {
    setSystemTime(new Date("2027-01-19T21:00:00Z"));
    await settings.set("serverTimezone", "UTC", "general");
    const evening = { ...maintenance, strategy: "recurring-weekday", timeRange: [time(22), time(23)] };
    await request("addMaintenance", evening);
    setSystemTime(new Date("2027-01-19T22:00:00Z"));
    const readTimezone = spyOn(server, "getTimezone").mockRejectedValue(new Error("unreadable"));
    const opened = maintenances()[0].modelMeta.job?.trigger();
    expect(await opened?.catch(String)).toContain("unreadable");
    readTimezone.mockRestore();
    expect(await status()).toBe("scheduled");
});

describe("while the opening of a window waits", () => {
    const nightly = {
        ...maintenance,
        strategy: "cron",
        cron: "0 23 * * *",
        durationMinutes: 120,
        timezoneOption: "UTC",
    };
    const opened = "2027-01-19 23:00:00";
    let release: () => void;
    let saved: Promise<void>;
    let job: Promise<unknown> | undefined;

    /** The job opens the window of 23:00 late, at 00:30, and then waits for the clients or for the database. */
    async function openLate(waitsFor: "clients" | "database") {
        setSystemTime(new Date("2027-01-19T22:00:00Z"));
        await request("addMaintenance", nightly);
        setSystemTime(new Date("2027-01-20T00:30:00Z"));
        const wait = Promise.withResolvers<void>();
        release = wait.resolve;
        const save = Promise.withResolvers<void>();
        saved = save.promise;
        if (waitsFor === "clients") {
            server.sendMaintenanceListByUserID = () => wait.promise.then(announce);
        }
        const repository = await repositories.runPromise(MaintenanceRepository);
        spyOn(repository, "saveOpening").mockImplementationOnce((...args) =>
            Effect.promise(async () => (waitsFor === "database" ? wait.promise : undefined)).pipe(
                Effect.andThen(repository.saveOpening(...args)),
                Effect.tap(() => Effect.sync(save.resolve))
            )
        );
        job = maintenances()[0].modelMeta.job?.trigger();
        expect(job).toBeDefined();
        expect(maintenances()[0].last_start_date).toBe(opened);
    }

    async function finish() {
        release();
        expect(await answer(Promise.resolve(job).then(() => "finished"))).toBe("finished");
        return stored();
    }

    test("for the clients, its start is stored already", async () => {
        await openLate("clients");
        expect(await answer(saved.then(() => "saved"))).toBe("saved");
        expect(await stored()).toMatchObject([{ last_start_date: opened }]);
        await finish();
    });

    test("for the database, the clients get the list already", async () => {
        const listed = Promise.withResolvers<void>();
        server.sendMaintenanceListByUserID = async () => {
            if (maintenances()[0].last_start_date === opened) {
                listed.resolve();
            }
            return {};
        };
        await openLate("database");
        expect(await answer(listed.promise.then(() => "listed"))).toBe("listed");
        expect(await stored()).toMatchObject([{ last_start_date: null }]);
        await finish();
    });

    test.each(["clients", "database"] as const)("for the %s, an edit keeps its newer start", async (waitsFor) => {
        await openLate(waitsFor);
        const midnight = { ...nightly, id: 1, strategy: "recurring-interval", timeRange: [time(0), time(1)] };
        expect(await request("editMaintenance", midnight)).toMatchObject({ ok: true });
        const newer = [{ strategy: "recurring-interval", last_start_date: "2027-01-20 00:00:00" }];
        expect(await stored()).toMatchObject(newer);
        expect(await finish()).toMatchObject(newer);
        expect(maintenances()).toMatchObject(newer);
    });

    test("for the database, an edit without an open window does not lose its start", async () => {
        await openLate("database");
        await request("editMaintenance", { ...nightly, id: 1, cron: "0 12 * * *", durationMinutes: 60 });
        expect(await finish()).toMatchObject([{ cron: "0 12 * * *", last_start_date: opened }]);
        expect(maintenances()).toMatchObject([{ last_start_date: opened }]);
    });

    test.each(["clients", "database"] as const)("for the %s, a pause stays", async (waitsFor) => {
        await openLate(waitsFor);
        expect(await act("pauseMaintenance")).toMatchObject({ ok: true });
        expect(await finish()).toMatchObject([{ active: 0, last_start_date: opened }]);
        expect(await status()).toBe("inactive");
    });

    test.each(["clients", "database"] as const)("for the %s, a delete stays", async (waitsFor) => {
        await openLate(waitsFor);
        expect(await act("deleteMaintenance")).toMatchObject({ ok: true });
        expect(await finish()).toEqual([]);
        expect(maintenances()).toEqual([]);
    });

    test("for the database, its start does not reach a restored one", async () => {
        await openLate("database");
        await repositories.runPromise(service.unload);
        await store.exec("UPDATE maintenance SET last_start_date = '2027-01-10 23:00:00'");
        await repositories.runPromise(service.load);
        expect(await finish()).toMatchObject([{ last_start_date: "2027-01-10 23:00:00" }]);
    });

    test("for the database, a start of the future that was stored before is replaced", async () => {
        await openLate("database");
        await finish();
        const [model] = maintenances();
        model.last_start_date = "2030-01-01 00:00:00";
        await store.exec("UPDATE maintenance SET last_start_date = '2030-01-01 00:00:00'");
        await model.modelMeta.job?.trigger();
        expect(await stored()).toMatchObject([{ last_start_date: opened }]);
    });
});

test("a maintenance with a timezone of its own does not ask for the one of the server", async () => {
    setSystemTime(new Date("2027-01-19T21:00:00Z"));
    const readTimezone = spyOn(server, "getTimezone").mockRejectedValue(new Error("unreadable"));
    const evening = {
        ...maintenance,
        strategy: "recurring-weekday",
        dateRange: ["2027-01-01 00:00:00", "2027-02-01 00:00:00"],
        timeRange: [time(22), time(23)],
        timezoneOption: "UTC",
    };
    expect(await request("addMaintenance", evening)).toMatchObject({ ok: true });
    expect(await repositories.runPromise(service.isOpen(1))).toBe(false);
    setSystemTime(new Date("2027-01-19T22:00:00Z"));
    await maintenances()[0].modelMeta.job?.trigger();
    expect(await repositories.runPromise(service.isOpen(1))).toBe(true);
    expect(await repositories.runPromise(service.list(1))).toMatchObject({
        1: { status: "under-maintenance", timezone: "UTC" },
    });
    expect(await request("editMaintenance", { ...evening, id: 1 })).toMatchObject({ ok: true });
    expect(await answer(server.applyTimezoneChange())).toEqual(new Set());
    expect(readTimezone).not.toHaveBeenCalled();
});

test.each([
    ["a manual", { strategy: "manual" }, true],
    ["a paused", { strategy: "recurring-weekday", active: false }, false],
    ["a repeating maintenance without dates", { strategy: "recurring-weekday" }, true],
])("whether %s one is open does not depend on the timezone of the server", async (_name, values, isOpen) => {
    setSystemTime(new Date("2027-01-19T03:00:00Z"));
    await request("addMaintenance", { ...maintenance, ...values, dateRange: [null] });
    using _reads = spyOn(server, "getTimezone").mockRejectedValue(new Error("unreadable"));
    expect(await repositories.runPromise(service.isOpen(1))).toBe(isOpen);
});

test("a list with several maintenances reads the timezone of the server once", async () => {
    await request("addMaintenance", { ...maintenance, strategy: "manual" });
    await request("addMaintenance", { ...maintenance, strategy: "manual" });
    using reads = spyOn(server, "getTimezone");
    expect(Object.keys(await repositories.runPromise(service.list(1)))).toEqual(["1", "2"]);
    expect(reads).toHaveBeenCalledTimes(1);
});

test("a new timezone that can be read only once still starts a maintenance again", async () => {
    // 22:30 in Tokyo and 19:00 in Kolkata
    setSystemTime(new Date("2027-01-19T13:30:00Z"));
    const evening = { ...maintenance, strategy: "recurring-weekday", timeRange: [time(22), time(23)] };
    await request("addMaintenance", evening);
    expect(await status()).toBe("under-maintenance");
    const readTimezone = spyOn(server, "getTimezone")
        .mockResolvedValueOnce("Asia/Kolkata")
        .mockRejectedValue(new Error("unreadable"));
    expect(await answer(server.applyTimezoneChange())).toEqual(new Set([1]));
    readTimezone.mockRestore();
    expect(await status()).toBe("scheduled");
    expect(maintenances()[0].modelMeta.job).toBeDefined();
});

test("a start stored as a number does not hide the window that a resume finds", async () => {
    setSystemTime(new Date("2027-01-19T22:30:00Z"));
    const everyOtherDay = {
        ...maintenance,
        strategy: "recurring-interval",
        intervalDay: 2,
        timezoneOption: "UTC",
        timeRange: [time(22), time(23)],
    };
    await request("addMaintenance", { ...everyOtherDay, active: false });
    await store.exec("UPDATE maintenance SET last_start_date = 946684800000");
    await restart();
    expect(await resume()).toMatchObject({ ok: true });
    expect(await starts()).toEqual(["2027-01-19 22:00:00"]);
    expect(maintenances()[0].last_start_date).toBe("2027-01-19 22:00:00");
    expect(await nextSlots()).toEqual(["2027-01-19T22:00:00.000Z", "2027-01-21T22:00:00.000Z"]);
});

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
    const [refused, valid] = Object.values(await repositories.runPromise(service.list(1)));
    expect(refused).toMatchObject({ status: "unknown", startError: expect.stringContaining("5L"), timeslotList: [] });
    expect(valid).toMatchObject({ status: "scheduled", timeslotList: [expect.any(Object)] });
    expect(valid).not.toHaveProperty("startError");

    await act("pauseMaintenance");
    expect(Object.values(await repositories.runPromise(service.list(1)))[0]).not.toHaveProperty("startError");
});

/** Opens at 10:30 in the timezone that the maintenance has. */
const morning = { ...maintenance, strategy: "recurring-interval", timeRange: [{ hours: 10, minutes: 30 }, time(12)] };

const nextStarts = async () => {
    const starts: Array<string | null> = [];
    for (const model of maintenances()) {
        const [first] = model.toJSON(await readZone()).timeslotList;
        starts.push(first ? String(first.startDate).slice(11, 16) : null);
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

        const runs = maintenances().map((model) => spyOn(model, "start"));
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
        spyOn(maintenances()[0], "start").mockImplementation(() => {
            throw new Error("cannot start");
        });
        const stored = await repositories.runPromise(MaintenanceRepository);
        const save = spyOn(stored, "saveStart").mockReturnValue(Effect.fail(toSqliteError(new Error("disk full"))));
        expect(await answer(server.applyTimezoneChange())).toEqual(new Set([1]));
        expect(save).toHaveBeenCalledTimes(2);
        const open = await readZone().then((zone) => maintenances().map((model) => model.isUnderMaintenance(zone)));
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

    test("does not miss a maintenance that started before the change and is listed after it", async () => {
        let change: Promise<void> | undefined;
        server.getTimezone = async () => {
            if (change !== undefined) {
                return "Asia/Kolkata";
            }
            change = server.setTimezone("Asia/Kolkata");
            await change;
            return "Asia/Tokyo";
        };
        await request("addMaintenance", morning);
        expect(await nextStarts()).toEqual(["05:00"]);
    });

    test("leaves jobs that read the timezone of the moment when they run", async () => {
        await request("addMaintenance", { ...maintenance, strategy: "cron" });
        await answer(server.setTimezone("Asia/Kolkata"));
        const readTimezone = spyOn(server, "getTimezone");
        await maintenances()[0].modelMeta.job?.trigger();
        expect(readTimezone).toHaveBeenCalled();
        readTimezone.mockRestore();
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
        expect(maintenances()[0].isUnderMaintenance(await readZone())).toBe(true);
        expect(await store.getRow("SELECT title, last_start_date FROM maintenance")).toEqual({
            title: "Changed elsewhere",
            last_start_date: "2026-12-24 05:00:00",
        });
        await answer(server.setTimezone("Asia/Tokyo"));
        expect(maintenances()[0].isUnderMaintenance(await readZone())).toBe(false);
    });
});
