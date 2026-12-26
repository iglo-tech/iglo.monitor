import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { openEvents, serverEvents, sessionEvents } from "./events";
import { ContractServer, projectRoot, until } from "./harness";
import type { Client } from "./harness";
import { manualMaintenance, monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

const listed = [...Object.keys(sessionEvents), ...openEvents].sort();

/** Event names in calls such as `socket.on("add"` and `socket.on(prefix + "join"` (cloudflared). */
function eventNames(files: Iterable<string>, call: RegExp) {
    const names = new Set<string>();
    for (const file of files) {
        const source = fs.readFileSync(path.join(projectRoot, file), "utf8");
        for (const [, prefix, name] of source.matchAll(call)) {
            names.add(prefix ? `cloudflared_${name}` : name);
        }
    }
    return [...names].sort();
}

function sources(pattern: string, isIncluded: (file: string) => boolean = () => true) {
    return [...new Bun.Glob(pattern).scanSync({ cwd: projectRoot })].filter(isIncluded);
}

// The only tests in this suite that read source code. A rewrite that registers or sends events in
// another way changes the patterns here; the lists in events.ts stay the contract.
describe("the coverage list", () => {
    test("has every event that the server registers", () => {
        const registered = eventNames(
            [...sources("src/server/socket-handlers/*.ts"), "src/server/server.ts"],
            /(?:\bsocket\.on\(|\bon(?:Request|OpenRequest|Notice)\(\s*runtime,\s*socket,\s*\{\s*event:)\s*(prefix \+ )?"([^"]+)"/g
        );
        expect(registered.filter((event) => event !== "disconnect")).toEqual(listed);
    });

    test("has every event that the frontend sends", () => {
        const sent = eventNames(
            sources("src/**/*.{ts,vue}", (file) => !file.startsWith("src/server/")),
            /(?:(?:getSocket\(\)|\bsocket)\s*\.emit|(?<![.\w])(?:request|socketRequest|socketEmit))\(\s*(prefix \+ )?"([^"]+)"/g
        );
        expect(sent.length).toBeGreaterThan(50);
        expect(sent.filter((event) => !listed.includes(event))).toEqual([]);
    });

    test("has every event that the server sends", () => {
        // `#emitMonitors` and `sendList` send the event they are given.
        const sent = eventNames(
            sources("src/server/**/*.ts"),
            /(?:\.(?:emit|#emitMonitors)\(|\bsendList\(\s*io,\s*userID,)\s*(prefix \+ )?"([^"]+)"/g
        );
        // `disconnect` stays inside the server.
        expect(sent.filter((event) => event !== "disconnect")).toEqual([...serverEvents]);
    });

    test("has a behaviour test for every event", () => {
        const files = sources("test/integration-test/contracts/*.test.ts", (file) => !file.endsWith("/events.test.ts"));
        const requested = new Set(eventNames(files, /\.(?:request|exchange|send|track)\(()\s*"([^"]+)"/g));
        const observed = new Set(eventNames(files, /(?:\.next|\.since|withList)\(()[^"]*?"([^"]+)"/g));
        expect(listed.filter((event) => !requested.has(event))).toEqual([]);
        expect(serverEvents.filter((event) => !observed.has(event))).toEqual([]);
    });
});

describe("a client that is not logged in", () => {
    let server: ContractServer;
    let admin: Client;
    let stranger: Client;
    let bystander: Client;

    beforeAll(async () => {
        ({ server, client: admin } = await ContractServer.startWithAdmin({ programs: { apprise: "" } }));
        const seeds: Array<[string, ...Array<unknown>]> = [
            // So that each test can have an address of its own.
            ["setSettings", { trustProxy: true }, ""],
            ["add", monitorPayload({ type: "manual", active: false })],
            ["addMaintenance", { ...manualMaintenance, active: false }, { monitors: [{ id: 1 }] }],
            ["addTag", { name: "Seeded", color: "#123456" }],
            ["addMonitorTag", 1, 1, "seeded"],
            ["addNotification", { name: "Seeded", type: "webhook" }, null],
            ["addProxy", { protocol: "http", host: "seeded.test", port: 8080, auth: false }, null],
            ["addDockerHost", { name: "Seeded", dockerType: "tcp", dockerDaemon: "tcp://seeded.test:2375" }, null],
            ["addRemoteBrowser", { name: "Seeded", url: "ws://seeded.test" }, null],
            ["addAPIKey", { name: "Seeded", active: true, expires: null }],
        ];
        for (const [event, ...args] of seeds) {
            expect(await admin.request(event, ...args)).toMatchObject({ ok: true });
        }
        stranger = await server.connect();
        bystander = await server.connect();
    });

    afterAll(() => server.dispose());

    test("is refused by every session event, once, without a change to stored data", async () => {
        const stored = server.dump();
        const mark = await admin.settle();
        const replies = Object.entries(sessionEvents).map(([event, { args, denied }]) => ({
            event,
            denied,
            received: stranger.track(event, ...args),
        }));
        // The server answers a socket's events concurrently, so wait for all of them, then for one more
        // round trip, in which a second listener would have answered too.
        await until(
            () => replies.every(({ denied, received }) => denied === null || received.length > 0),
            "every session event to be refused"
        );
        await stranger.settle();

        expect(
            Object.fromEntries(replies.map(({ event, received }) => [event, received.map(({ envelope }) => envelope)]))
        ).toEqual(
            Object.fromEntries(
                replies.map(({ event, denied }) => [event, denied === null ? [] : [{ type: "reply", args: [denied] }]])
            )
        );
        expect(server.dump()).toEqual(stored);
        await admin.settle();
        expect(admin.since(mark)).toEqual([]);
        expect([admin.closed, stranger.closed, bystander.closed]).toEqual([false, false, false]);
    });

    test("is refused at once, also while the database has other work to do", async () => {
        const { promise: held, resolve: release } = Promise.withResolvers<Response>();
        server.outbound.respond = () => held;
        const visitor = await server.connect({ "x-forwarded-for": "203.0.113.2" });
        const hook = { name: "Hook", type: "webhook", webhookURL: "http://hook.test/hook", webhookContentType: "json" };
        const slow = admin.request("testNotification", hook);
        await until(() => server.outbound.requests.length === 1, "the notification");
        const cleared = admin.request("clearStatistics");
        const isHeldBack = () =>
            fetch(server.url, { signal: AbortSignal.timeout(300) }).then(
                () => false,
                () => true
            );
        await until(isHeldBack, "the clear holds back other requests");

        const replies = Object.entries(sessionEvents).map(([event, { args, denied }]) => ({
            event,
            denied,
            received: visitor.track(event, ...args),
        }));
        await Bun.sleep(2000);
        const unanswered = replies.filter(({ denied, received }) => denied !== null && received.length === 0);
        release(new Response());
        expect(unanswered.map(({ event }) => event)).toEqual([]);
        await Promise.all([slow, cleared]);
    });

    test("does not hold back others with any event", async () => {
        const { promise: held, resolve: release } = Promise.withResolvers<Response>();
        const before = server.outbound.requests.length;
        server.outbound.respond = () => held;
        const visitor = await server.connect({ "x-forwarded-for": "203.0.113.1" });
        const hook = { name: "Hook", type: "webhook", webhookURL: "http://hook.test/hook", webhookContentType: "json" };
        const slow = admin.request("testNotification", hook);
        await until(() => server.outbound.requests.length > before, "the notification");
        for (const [event, { args }] of Object.entries(sessionEvents)) {
            visitor.track(event, ...args);
        }
        await Bun.sleep(500);
        const settings = await Promise.race([admin.request("getSettings"), Bun.sleep(3000).then(() => "held back")]);
        release(new Response());
        expect(settings).toMatchObject({ ok: true });
        await slow;
    });

    test("receives nothing but the login request", async () => {
        stranger.send("cloudflared_join");
        const mark = admin.mark();
        admin.send("cloudflared_join");
        await admin.next(mark, "cloudflared_token");
        admin.send("cloudflared_start", "");
        await admin.next(mark, "cloudflared_errorMessage");
        await admin.request("editTag", { id: 1, name: "Renamed", color: "#654321" });
        await stranger.settle();
        expect(stranger.events).toEqual([{ event: "loginRequired", args: [] }]);
    });
});
