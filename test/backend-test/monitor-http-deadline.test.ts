import { defaultAppConfig } from "@/../test/app-config";
import { afterAll, afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { checkHttpMonitor } from "@/server/monitor-http";

type Answer = { afterMs: number; status?: number } | "never";

const timeoutMs = 2000;
const requests: Array<string> = [];
let answers: Record<string, Array<Answer>> = {};
let clock = 0;

// Each answer moves the clock that the monitor reads, so no test waits for the time that it is about.
const service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
        const { pathname } = new URL(request.url);
        requests.push(`${pathname} ${request.headers.get("authorization")?.replace(/^Basic .+/, "client") ?? ""}`);
        const answer = answers[pathname]?.shift() ?? "never";
        if (answer === "never") {
            return new Promise<Response>(() => {});
        }
        clock += answer.afterMs;
        setSystemTime(clock);
        return Response.json({ access_token: "new", token_type: "Bearer" }, { status: answer.status ?? 200 });
    },
});

beforeEach(() => {
    clock = Date.UTC(2026, 7, 7, 12);
    setSystemTime(clock);
    requests.length = 0;
});
afterEach(() => {
    setSystemTime();
});
afterAll(() => service.stop(true));

function check() {
    const heartbeat: Parameters<typeof checkHttpMonitor>[1] = {};
    const monitor: Parameters<typeof checkHttpMonitor>[0] = {
        id: 1,
        name: "OAuth",
        type: "http",
        url: `${service.url}page`,
        timeout: timeoutMs / 1000,
        maxredirects: 0,
        keyword: "",
        jsonPath: "",
        jsonPathOperator: "",
        expectedValue: "",
        user_id: 1,
        auth_method: "oauth2-cc",
        // Known to the monitor as valid, refused by the page.
        oauthAccessToken: { access_token: "old", token_type: "Bearer", expires_at: clock / 1000 + 3600 },
        oauth_token_url: `${service.url}token`,
        oauth_client_id: "id",
        oauth_client_secret: "secret",
        getAcceptedStatuscodes: () => ["200-299"],
        getIgnoreTls: () => false,
        isInvertKeyword: () => false,
        isEnabledExpiryNotification: () => false,
        getSaveResponse: () => false,
        getSaveErrorResponse: () => false,
        saveResponseData: () => Promise.resolve(),
        handleTlsInfo: () => Promise.resolve(),
    };
    return checkHttpMonitor(
        monitor,
        heartbeat,
        { getRow: () => Promise.resolve(null) },
        {
            config: defaultAppConfig,
            notificationProviderRegistry: undefined,
            settings: undefined,
        }
    ).then(
        () => heartbeat.msg,
        (error: unknown) => (error instanceof Error ? error.message : error)
    );
}

const refused = (afterMs: number) => ({ afterMs, status: 401 });
const first = "/page Bearer old";
const token = "/token client";
const second = "/page Bearer new";

test.each<[string, Record<string, Array<Answer>>, string, Array<string>]>([
    [
        "a refresh within the timeout is followed by a second request",
        { "/page": [refused(1000), { afterMs: 400 }], "/token": [{ afterMs: 500 }] },
        "200 - OK",
        [first, token, second],
    ],
    [
        "the token request gets only the time that the first request left",
        { "/page": [refused(1700)] },
        "OAuth token request timed out after 300ms",
        [first, token],
    ],
    [
        "the second request gets only the time that the refresh left",
        { "/page": [refused(1000)], "/token": [{ afterMs: 700 }] },
        "timeout of 300ms exceeded",
        [first, token, second],
    ],
    [
        "no token is requested when the first request used all the time",
        { "/page": [refused(timeoutMs)] },
        "HTTP monitor timed out while refreshing OAuth credentials",
        [first],
    ],
    [
        "the page is not requested again when the refresh used all the time",
        { "/page": [refused(1000)], "/token": [{ afterMs: 1000 }] },
        "HTTP monitor timed out after refreshing OAuth credentials",
        [first, token],
    ],
    [
        "a second refusal is final",
        { "/page": [refused(100), refused(100)], "/token": [{ afterMs: 100 }] },
        "Request failed with status code 401",
        [first, token, second],
    ],
])("%s", async (_name, planned, result, expected) => {
    answers = planned;
    expect(await check()).toBe(result);
    expect(requests).toEqual(expected);
});
