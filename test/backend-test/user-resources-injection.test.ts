import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { makeRepositories } from "@/../test/repositories";
import {
    sendAPIKeyList,
    sendDockerHostList,
    sendNotificationList,
    sendProxyList,
    sendRemoteBrowserList,
} from "@/server/client";
import { SQLiteStore } from "@/server/sqlite-store";
import { ApiKeys } from "@/server/repositories/api-keys";
import { DockerHosts } from "@/server/repositories/docker-hosts";
import { RemoteBrowsers } from "@/server/repositories/remote-browsers";
import { Notification } from "@/server/notification";
import { Proxy } from "@/server/proxy";
import { resolveCoreHttpProxy } from "@/server/proxy-validation";

const directories = [];

async function createStore() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-user-resources-"));
    directories.push(directory);
    const store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    await store.exec("INSERT INTO user (id, username, password, active) VALUES (?, ?, ?, ?)", [1, "owner", "x", 1]);
    await store.exec("INSERT INTO user (id, username, password, active) VALUES (?, ?, ?, ?)", [2, "other", "x", 1]);
    return store;
}

afterEach(async () => {
    for (const directory of directories.splice(0)) {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

const addKey = (name: string) => ApiKeys.use((keys) => keys.add({ name, active: true, expires: null }, "hash", 1));

describe("user resource storage injection", () => {
    test("keeps API keys and user resources isolated, including list emissions", async () => {
        const first = await createStore();
        const second = await createStore();
        const repositories = makeRepositories(first);
        const emissions = [];
        const io = { to: () => ({ emit: (event, payload) => emissions.push([event, payload]) }) };
        const socket = { userID: 1 };

        try {
            const key = await repositories.runPromise(addKey("first"));
            await makeRepositories(second).runPromise(addKey("second"));
            const proxy = await Proxy.save(
                first,
                { protocol: "http", host: "proxy.example", port: 8080, auth: false, active: true, default: false },
                null,
                1
            );
            const notification = await Notification.save(
                first,
                { name: "mail", type: "smtp", isDefault: false },
                null,
                1
            );
            const docker = await repositories.runPromise(
                DockerHosts.use((hosts) =>
                    hosts.add({ name: "docker", dockerDaemon: "/var/run/docker.sock", dockerType: "socket" }, 1)
                )
            );
            const browser = await repositories.runPromise(
                RemoteBrowsers.use((browsers) => browsers.add({ name: "browser", url: "https://browser.example" }, 1))
            );

            await Promise.all([
                sendAPIKeyList(repositories, io, socket),
                sendProxyList(first, io, socket),
                sendNotificationList(first, io, socket),
                sendDockerHostList(repositories, io, socket),
                sendRemoteBrowserList(repositories, io, socket),
            ]);

            expect(emissions).toEqual(
                expect.arrayContaining([
                    ["apiKeyList", [expect.objectContaining({ id: key, name: "first" })]],
                    ["proxyList", [expect.objectContaining({ id: proxy.id, host: "proxy.example" })]],
                    ["notificationList", [expect.objectContaining({ id: notification.id, name: "mail" })]],
                    ["dockerHostList", [expect.objectContaining({ id: docker, name: "docker" })]],
                    ["remoteBrowserList", [expect.objectContaining({ id: browser, name: "browser" })]],
                ])
            );
            expect(await second.count("api_key")).toBe(1);
            expect(await second.count("proxy")).toBe(0);
            expect(await second.count("notification")).toBe(0);
            expect(await second.count("docker_host")).toBe(0);
            expect(await second.count("remote_browser")).toBe(0);
        } finally {
            await first.close();
            await second.close();
        }
    });

    test("enforces resource ownership through the injected store", async () => {
        const store = await createStore();

        try {
            const proxy = await Proxy.save(
                store,
                { protocol: "http", host: "proxy.example", port: 8080, auth: false, active: true, default: false },
                null,
                1
            );
            const notification = await Notification.save(
                store,
                { name: "mail", type: "smtp", isDefault: false },
                null,
                1
            );

            await expect(resolveCoreHttpProxy(store, "http", proxy.id, 2, false)).rejects.toThrow("unavailable");
            await expect(Notification.delete(store, notification.id, 2)).rejects.toThrow("not found");
            await expect(Proxy.delete(store, proxy.id, 2)).rejects.toThrow("not found");
        } finally {
            await store.close();
        }
    });

    test("stores and validates notification resend cadence in its config", async () => {
        const store = await createStore();

        try {
            const notification = await Notification.save(
                store,
                { name: "mail", type: "smtp", isDefault: false, resendInterval: "30" },
                null,
                1
            );
            expect(JSON.parse(notification.config)).toMatchObject({ resendInterval: 30 });

            for (const value of ["", "bogus", NaN, Infinity, -Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, null]) {
                await expect(
                    Notification.save(store, { name: "mail", type: "smtp", resendInterval: value }, notification.id, 1)
                ).rejects.toThrow("Resend interval must be a non-negative integer number of minutes");
            }
        } finally {
            await store.close();
        }
    });
});
