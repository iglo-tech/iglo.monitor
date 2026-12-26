import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { createVersionChecker } from "@/server/check-version";
import httpClient from "@/server/http-client";
import { log } from "@/server/logger";
import { version } from "@/package-meta";

const HOUR = 3_600_000;
const URL = "https://api.github.com/repos/iglo-tech/iglo.monitor/releases/latest";

let stored: boolean | null;
let release: () => Promise<{ data: { tag_name?: string | number } | null }>;
let get: ReturnType<typeof spyOn<typeof httpClient, "get">>;
let info: ReturnType<typeof spyOn<typeof log, "info">>;
let checkers: Array<ReturnType<typeof createVersionChecker>>;

const settings = { get: async (key: string) => (key === "checkUpdate" ? stored : null) };

function startChecker(pretendUpdateExists = false) {
    const checker = createVersionChecker(settings, pretendUpdateExists);
    checkers.push(checker);
    checker.start();
    return checker;
}

/** Lets a check that has begun end. */
async function settle() {
    for (let turn = 0; turn < 20; turn++) {
        await Promise.resolve();
    }
}

async function pass(hours: number) {
    jest.advanceTimersByTime(hours * HOUR);
    await settle();
}

beforeEach(() => {
    jest.useFakeTimers();
    checkers = [];
    stored = null;
    release = async () => ({ data: { tag_name: "v9.8.7" } });
    get = spyOn(httpClient, "get").mockImplementation(async () => ({
        ...(await release()),
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        url: URL,
        request: null,
    }));
    info = spyOn(log, "info").mockImplementation(() => {});
});

afterEach(() => {
    for (const checker of checkers) {
        checker.stop();
    }
    get.mockRestore();
    info.mockRestore();
    jest.useRealTimers();
});

test("the newest version is unknown until the first check, which begins with the start", async () => {
    const checker = startChecker();
    expect(checker.version).toBe(version);
    expect(checker.latestVersion).toBeNull();
    await settle();
    expect(checker.latestVersion).toBe("9.8.7");
    expect(get.mock.calls).toEqual([[URL]]);
});

test("it is checked again every 48 hours, and no more after the stop", async () => {
    const checker = startChecker();
    await settle();
    release = async () => ({ data: { tag_name: "10.0.0" } });
    await pass(47);
    expect(checker.latestVersion).toBe("9.8.7");
    await pass(1);
    expect(checker.latestVersion).toBe("10.0.0");
    await pass(48);
    expect(get).toHaveBeenCalledTimes(3);
    checker.stop();
    await pass(96);
    expect(get).toHaveBeenCalledTimes(3);
    expect(checker.latestVersion).toBe("10.0.0");
});

test("the setting is read before every check, and only false turns it off", async () => {
    stored = false;
    const checker = startChecker();
    await settle();
    expect(get).not.toHaveBeenCalled();
    stored = true;
    await pass(48);
    expect(checker.latestVersion).toBe("9.8.7");
    stored = false;
    await pass(48);
    expect(get).toHaveBeenCalledTimes(1);
    expect(checker.latestVersion).toBe("9.8.7");
});

test.each([
    ["no tag", async () => ({ data: {} })],
    ["a tag that is no text", async () => ({ data: { tag_name: 5 } })],
    ["no data", async () => ({ data: null })],
])("an answer with %s changes nothing", async (_case, answer) => {
    const checker = startChecker();
    await settle();
    release = answer;
    await pass(48);
    expect(checker.latestVersion).toBe("9.8.7");
    expect(info).not.toHaveBeenCalled();
});

test("a failed check is logged without its error, keeps the version, and the next one comes", async () => {
    const checker = startChecker();
    await settle();
    release = () => Promise.reject(new Error("private detail"));
    await pass(48);
    expect(checker.latestVersion).toBe("9.8.7");
    expect(info.mock.calls).toEqual([["update-checker", "Failed to check for new versions"]]);
    release = async () => ({ data: { tag_name: "v9.9.0" } });
    await pass(48);
    expect(checker.latestVersion).toBe("9.9.0");
});

test("a test of the page can pretend that there is an update", async () => {
    const checker = startChecker(true);
    await settle();
    expect(checker.latestVersion).toBe("1000.0.0");
});
