import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import TestDB from "@/../test/mock-testdb";
import { makeRepositories } from "@/../test/repositories";
import { MaintenanceRepository } from "@/server/repositories/maintenances";

let database: TestDB;
let runtime: ReturnType<typeof makeRepositories>;
const repository = () => runtime.runSync(MaintenanceRepository);

beforeEach(async () => {
    database = new TestDB();
    await database.create();
    runtime = makeRepositories(database.store);
    await runtime.runPromise(MaintenanceRepository);
    await database.store.exec("INSERT INTO user (id, username) VALUES (1, 'owner'), (2, 'other')");
    for (const [id, owner] of [
        [1, 1],
        [2, 1],
        [3, 2],
    ]) {
        await database.store.exec("INSERT INTO monitor (id, name, user_id, type) VALUES (?, 'Monitor', ?, 'manual')", [
            id,
            owner,
        ]);
    }
});

afterEach(async () => {
    await runtime.dispose();
    await database.destroy();
});

const window = { title: "Window", description: "", user_id: 1, active: true, strategy: "manual" };
const rows = () => database.store.getAll("SELECT * FROM maintenance ORDER BY id");
const links = () => database.store.getAll("SELECT maintenance_id, monitor_id FROM monitor_maintenance ORDER BY id");
const refuse = (statement: string) =>
    database.store.exec(`CREATE TRIGGER refuse BEFORE ${statement} BEGIN SELECT RAISE(ABORT, 'refused'); END`);

test("a new maintenance keeps the defaults of the columns that it does not name", async () => {
    const id = await runtime.runPromise(repository().add({ ...window, weekdays: undefined }, [2, 1]));
    expect(await rows()).toEqual([
        expect.objectContaining({ id, title: "Window", active: 1, weekdays: null, days_of_month: "[]" }),
    ]);
    expect(await links()).toEqual([
        { maintenance_id: id, monitor_id: 2 },
        { maintenance_id: id, monitor_id: 1 },
    ]);
    expect(await runtime.runPromise(repository().monitorsOf(id))).toEqual([{ id: 2 }, { id: 1 }]);
});

test("a change writes the named columns, and the monitors only if they are given", async () => {
    const first = await runtime.runPromise(repository().add(window, [1]));
    const second = await runtime.runPromise(repository().add(window, [2]));
    const [before, untouched] = await rows();
    await runtime.runPromise(repository().change(first, { title: "Changed" }, null));
    expect(await rows()).toEqual([{ ...before, title: "Changed" }, untouched]);
    expect(await links()).toHaveLength(2);
    await runtime.runPromise(repository().change(first, { title: "Again" }, []));
    expect(await links()).toEqual([{ maintenance_id: second, monitor_id: 2 }]);
});

describe("a change keeps the newer start of a window", () => {
    const older = "2027-01-19 22:15:00";
    const newer = "2027-01-19 22:29:59";
    const [oldNumber, newNumber] = [Date.UTC(2000, 0, 1), Date.UTC(2030, 0, 1)];
    test.each([
        [older, newer, newer],
        [newer, older, newer],
        [oldNumber, older, older],
        [newNumber, older, newNumber],
        ["not a date", older, older],
        [null, older, older],
        [newer, undefined, newer],
        ["not a date", undefined, "not a date"],
    ])("of %p and %p", async (before, last_start_date, after) => {
        const id = await runtime.runPromise(repository().add({ ...window, last_start_date: before }, []));
        const values = last_start_date === undefined ? {} : { last_start_date };
        await runtime.runPromise(repository().change(id, { title: "Changed", ...values }, null));
        expect(await rows()).toMatchObject([{ title: "Changed", last_start_date: after }]);
    });
});

describe("a refused write changes nothing", () => {
    test("when it is new", async () => {
        await refuse("INSERT ON monitor_maintenance");
        expect(await runtime.runPromise(repository().add(window, [1])).catch(String)).toContain("refused");
        expect(await rows()).toEqual([]);
    });

    test.each(["change", "replaceMonitors"] as const)("with %s", async (method) => {
        const id = await runtime.runPromise(repository().add(window, [1]));
        const before = [await rows(), await links()];
        await refuse("INSERT ON monitor_maintenance");
        const writes = {
            change: () => repository().change(id, { title: "Changed" }, [2]),
            replaceMonitors: () => repository().replaceMonitors(id, [2]),
        };
        expect(await runtime.runPromise(writes[method]()).catch(String)).toContain("refused");
        expect([await rows(), await links()]).toEqual(before);
    });
});

test("only the owner pauses and deletes, and a missing maintenance is reported", async () => {
    const id = await runtime.runPromise(repository().add(window, []));
    const other = await runtime.runPromise(repository().add({ ...window, user_id: 2 }, []));
    const missing = "Maintenance not found";
    expect(await runtime.runPromise(repository().pause(id, 2)).catch(String)).toContain(missing);
    expect(await runtime.runPromise(repository().delete(id, 2)).catch(String)).toContain(missing);
    expect(await rows()).toMatchObject([{ active: 1 }, { active: 1 }]);
    await runtime.runPromise(repository().pause(id, 1));
    expect(await rows()).toMatchObject([{ active: 0 }, { active: 1 }]);
    await runtime.runPromise(repository().delete(id, 1));
    expect(await rows()).toMatchObject([{ id: other }]);
    expect(await runtime.runPromise(repository().find(id)).catch(String)).toContain(missing);
    expect(await runtime.runPromise(repository().change(id, { title: "Late" }, [1])).catch(String)).toContain(missing);
    expect(await links()).toEqual([]);
    // The job of a deleted maintenance can still store its start.
    await runtime.runPromise(repository().saveStart(id, { last_start_date: "2027-01-01 00:00:00" }));
    expect(await rows()).toMatchObject([{ id: other, last_start_date: null }]);
});

test("a monitor of another account is not an own one", async () => {
    expect(await runtime.runPromise(repository().ownsMonitor(1, 1))).toBe(true);
    expect(await runtime.runPromise(repository().ownsMonitor(3, 1))).toBe(false);
    expect(await runtime.runPromise(repository().ownsMonitor(9, 1))).toBe(false);
});

test("dates are read as they are stored, and columns of another program stay out", async () => {
    const numbers = { start_date: 1_798_761_600_000, end_date: 1_798_848_000_000, last_start_date: 1_798_761_600_000 };
    const texts = { start_date: "2027-01-01T00:00", end_date: "2027-01-02 00:00:00", last_start_date: "not a date" };
    await runtime.runPromise(repository().add({ ...window, ...numbers }, []));
    await runtime.runPromise(repository().add({ ...window, ...texts }, []));
    await database.store.exec("ALTER TABLE maintenance ADD COLUMN extra TEXT DEFAULT 'other'");
    const listed = await runtime.runPromise(repository().list);
    expect(listed).toMatchObject([numbers, texts]);
    expect(listed[0]).not.toHaveProperty("extra");
    expect(await runtime.runPromise(repository().find(1))).toEqual(listed[0]);
});
