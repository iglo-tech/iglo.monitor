import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { withMonitorLifecycle } from "@/../test/monitor-lifecycle";
import { unusedDataPaths } from "@/../test/app-config";
import { RealBrowserMonitorType } from "@/server/monitor-types/real-browser-monitor-type";
import passwordHash from "@/server/password-hash";
import { RemoteBrowserRepository } from "@/server/repositories/remote-browsers";
import { LoadedMonitor } from "@/server/services/monitor-runner";
import { apiKeySocketHandler } from "@/server/socket-handlers/api-key-socket-handler";
import { clearSocketHandler } from "@/server/socket-handlers/clear-socket-handler";
import { remoteBrowserSocketHandler } from "@/server/socket-handlers/remote-browser-socket-handler";
import { accounts, createSocketHandlers, interruptions } from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";

const { admin, other } = accounts;
const adminMonitor = 1;
const otherMonitor = 2;

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let client: Client;

const heartbeatsOf = (monitorID: number) =>
    handlers.store.getCell("SELECT COUNT(*) FROM heartbeat WHERE monitor_id = ?", [monitorID]);
const heartbeatLists = ({ received }: Client) =>
    received.filter((message) => message.includes('"heartbeatList"')).length;

beforeEach(async () => {
    handlers = await createSocketHandlers();
    client = await handlers.connect();
    expect(await client.loginAs(admin)).toEqual({ ok: true });
});

afterEach(() => handlers.dispose());

describe("clearing the history", () => {
    let running: Set<number>;
    let onStop: () => Promise<void>;
    let onRestart: () => Promise<void>;

    beforeEach(async () => {
        const { store, realtime, heartbeats } = handlers;
        running = new Set([adminMonitor, otherMonitor]);
        onStop = async () => {};
        onRestart = async () => {};

        const loaded: Array<LoadedMonitor> = [];
        for (const [id, owner] of [
            [adminMonitor, admin],
            [otherMonitor, other],
        ] as const) {
            await store.exec("INSERT INTO monitor (id, name, user_id) VALUES (?, ?, ?)", [
                id,
                owner.username,
                owner.id,
            ]);
            await store.exec(
                "INSERT INTO heartbeat (monitor_id, status, msg, time) VALUES (?, 1, 'up', '2026-01-01 00:00:00')",
                [id]
            );
            loaded.push(
                new LoadedMonitor({
                    id,
                    user_id: owner.id,
                    active: 1,
                    interval: 60,
                    type: "http",
                    normalizeRuntimeConfig: () => {},
                })
            );
        }

        const suspend = async (isSelected: (monitor: LoadedMonitor) => boolean) => {
            const ids = loaded.flatMap((monitor) => (isSelected(monitor) ? [monitor.id] : []));
            for (const id of ids) {
                running.delete(id);
            }
            await onStop();
            return Effect.promise(async () => {
                for (const id of ids) {
                    running.add(id);
                }
                await onRestart();
            });
        };
        const runtime = withMonitorLifecycle(heartbeats.runtime, {
            suspend: (isSelected = () => true) => Effect.promise(() => suspend(isSelected)),
        });
        clearSocketHandler(client.socket, runtime, realtime);
    });

    const events: Array<[string, Array<unknown>]> = [
        ["clearHeartbeats", [adminMonitor]],
        ["clearStatistics", []],
    ];

    describe.each(events)("%s", (event, args) => {
        test.each(interruptions)(
            "after %s only clears the first account and restarts its monitor",
            async (_name, act) => {
                onStop = async () => {
                    await act(client);
                };

                const reply = await client.request(event, ...args);
                expect({
                    reply,
                    running,
                    heartbeats: [await heartbeatsOf(adminMonitor), await heartbeatsOf(otherMonitor)],
                }).toEqual({ reply: { ok: true }, running: new Set([adminMonitor, otherMonitor]), heartbeats: [0, 1] });
            }
        );
    });

    test.each(interruptions)("after %s the cleared list only goes to the first account", async (_name, act) => {
        const adminTab = await handlers.connect();
        const otherTab = await handlers.connect();
        await adminTab.loginAs(admin);
        await otherTab.loginAs(other);
        adminTab.received.length = 0;
        otherTab.received.length = 0;
        onRestart = async () => {
            await act(client);
        };

        expect(await client.request("clearHeartbeats", adminMonitor)).toEqual({ ok: true });
        expect({ admin: heartbeatLists(adminTab), other: heartbeatLists(otherTab) }).toEqual({ admin: 1, other: 0 });
    });
});

/** Runs `act` once, right after a remote browser was stored or deleted. */
async function afterBrowserWrite(method: "change" | "delete", act: () => Promise<object>) {
    const browsers = await handlers.repositories.runPromise(RemoteBrowserRepository);
    const acted = Effect.promise(act);
    return method === "change"
        ? spyOn(browsers, method).mockImplementationOnce((...args) => Effect.tap(browsers.change(...args), () => acted))
        : spyOn(browsers, method).mockImplementationOnce((...args) =>
              Effect.tap(browsers.delete(...args), () => acted)
          );
}

describe("remote browsers", () => {
    const remoteBrowser = { name: "browser", url: "ws://127.0.0.1:1" };
    let connections: Map<string, object>;
    let id: number;

    beforeEach(async () => {
        const { store, repositories, settings, server, realtime } = handlers;
        id = await repositories.runPromise(
            RemoteBrowserRepository.use((browsers) => browsers.add(remoteBrowser, admin.id))
        );
        const key = `remote:${admin.id}:${id}:${remoteBrowser.url}`;
        connections = new Map();
        connections.set(key, {
            owners: connections,
            key,
            abortController: new AbortController(),
            acquiredProcesses: new Set(),
            acquisition: Promise.resolve(),
        });
        const browsers = Object.assign(
            new RealBrowserMonitorType(store, settings, {
                allowAnyExecutable: false,
                installChromium: false,
                searchPath: "",
                screenshotDir: unusedDataPaths.screenshotDir,
            }),
            { browserOwners: connections }
        );
        spyOn(server, "getLoadedMonitorType").mockReturnValue(browsers);
        remoteBrowserSocketHandler(client.socket, repositories, realtime, server);
    });

    test.each(interruptions)("an edit closes the old connection after %s", async (_name, act) => {
        const saved = await afterBrowserWrite("change", () => act(client));
        try {
            const changed = { ...remoteBrowser, url: "ws://127.0.0.1:2" };
            expect(await client.request("addRemoteBrowser", changed, id)).toMatchObject({ ok: true });
        } finally {
            expect(saved).toHaveBeenCalled();
            saved.mockRestore();
        }
        expect(connections.size).toBe(0);
    });

    test.each(interruptions)("a deletion closes the connection after %s", async (_name, act) => {
        const deleted = await afterBrowserWrite("delete", () => act(client));
        try {
            expect(await client.request("deleteRemoteBrowser", id)).toMatchObject({ ok: true });
        } finally {
            expect(deleted).toHaveBeenCalled();
            deleted.mockRestore();
        }
        expect(connections.size).toBe(0);
    });

    test.each(["addRemoteBrowser", "deleteRemoteBrowser"])(
        "%s closes the connection also for a padded ID",
        async (event) => {
            const args = event === "addRemoteBrowser" ? [remoteBrowser] : [];
            expect(await client.request(event, ...args, `00${id}`)).toMatchObject({ ok: true });
            expect(connections.size).toBe(0);
        }
    );
});

const endings: typeof interruptions = [
    ...interruptions,
    [
        "a closed connection",
        async (closing) => {
            closing.close();
            return {};
        },
    ],
];

test.each(endings)("no API key is created after %s", async (_name, act) => {
    const { store, repositories, realtime } = handlers;
    apiKeySocketHandler(client.socket, repositories, realtime);
    const { generate } = passwordHash;
    const hashed = spyOn(passwordHash, "generate").mockImplementationOnce(async (plain) => {
        const hash = await generate(plain);
        await act(client);
        return hash;
    });
    try {
        const reply = await client.request("addAPIKey", { name: "key", active: true, expires: null });
        expect(await store.getCell("SELECT COUNT(*) FROM api_key")).toBe(0);
        expect(reply).toEqual({ ok: false, msg: "You are not logged in." });
    } finally {
        hashed.mockRestore();
    }
});
