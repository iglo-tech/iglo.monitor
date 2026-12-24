import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { BackgroundJobs } from "@/server/jobs";
import { log } from "@/server/logger";

let timezone: string;
let running: Array<string>;
let scheduled: Array<string>;
let jobs: BackgroundJobs;
let errors: ReturnType<typeof spyOn<typeof log, "error">>;

const schedule = (zone: string) => {
    if (zone === "+02:00") {
        throw new Error("unknown time zone");
    }
    scheduled.push(zone);
    running.push(zone);
    return [{ stop: () => running.splice(running.indexOf(zone), 1) }];
};

beforeEach(() => {
    timezone = "UTC";
    running = [];
    scheduled = [];
    errors = spyOn(log, "error").mockImplementation(() => {});
    jobs = new BackgroundJobs(() => Promise.resolve(timezone), schedule);
});

afterEach(() => errors.mockRestore());

const change = (next: string) => {
    timezone = next;
    return jobs.changeTimezone();
};

test("jobs are registered again only for another timezone", async () => {
    await jobs.start();
    await change("UTC");
    expect(scheduled).toEqual(["UTC"]);
    await change("Asia/Tokyo");
    expect(scheduled).toEqual(["UTC", "Asia/Tokyo"]);
    expect(running).toEqual(["Asia/Tokyo"]);
});

test("jobs that do not run are not started by a change, also if they stop during it", async () => {
    await change("Asia/Tokyo");
    expect(scheduled).toEqual([]);
    await jobs.start();
    const pending = change("UTC");
    jobs.stop();
    await pending;
    expect(running).toEqual([]);
    expect(scheduled).toEqual(["Asia/Tokyo"]);

    await jobs.start();
    expect(running).toEqual(["UTC"]);
    jobs.stop();
    expect(running).toEqual([]);
});

test("jobs that start again keep their timezone and run once", async () => {
    await jobs.start();
    jobs.stop();
    await Promise.all([jobs.start(), jobs.changeTimezone()]);
    expect(running).toEqual(["UTC"]);
});

test("the last of several changes wins, also if an earlier one is read later", async () => {
    let reads = 0;
    jobs = new BackgroundJobs(async () => {
        // Each read sees the timezone of its own moment, and the first one takes the longest.
        const seen = timezone;
        reads += 1;
        await Bun.sleep(reads === 1 ? 20 : 0);
        return seen;
    }, schedule);
    const started = jobs.start();
    await Bun.sleep(1);
    await Promise.all([started, change("Asia/Tokyo"), change("America/New_York")]);
    expect(running).toEqual(["America/New_York"]);
});

test("jobs keep their timezone if they cannot have the new one, and the next change works", async () => {
    await jobs.start();
    await change("+02:00");
    expect(running).toEqual(["UTC"]);
    expect(errors).toHaveBeenCalledWith("jobs", "Could not change the timezone of the jobs: unknown time zone");
    await change("Asia/Tokyo");
    expect(running).toEqual(["Asia/Tokyo"]);
});

test("a start that fails says so", async () => {
    timezone = "+02:00";
    expect(await jobs.start().then(() => null, String)).toBe("Error: unknown time zone");
});
