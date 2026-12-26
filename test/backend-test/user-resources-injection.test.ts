import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeRepositories } from "@/../test/repositories";
import {
    sendAPIKeyList,
    sendDockerHostList,
    sendNotificationList,
    sendProxyList,
    sendRemoteBrowserList,
} from "@/server/client";
import { SQLiteStore } from "@/server/sqlite-store";
import { ApiKeyRepository } from "@/server/repositories/api-keys";
import { DockerHostRepository } from "@/server/repositories/docker-hosts";
import { RemoteBrowserRepository } from "@/server/repositories/remote-browsers";
import { NotificationRepository } from "@/server/repositories/notifications";
import { ProxyRepository } from "@/server/repositories/proxies";
import { toNotificationInput } from "@/server/notification";
import { resolveCoreHttpProxy, validateProxyDefinition } from "@/server/proxy-validation";

const directories: Array<string> = [];

async function createStore() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-user-resources-"));
    directories.push(directory);
    const store = new SQLiteStore();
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

const addKey = (name: string) =>
    ApiKeyRepository.use((keys) => keys.add({ name, active: true, expires: null }, "hash", 1));

const mail = { name: "mail", type: "smtp", applyExisting: true };

const addProxy = ProxyRepository.use((proxies) =>
    proxies.add(validateProxyDefinition({ protocol: "http", host: "proxy.example", port: 8080 }), false, 1)
);
const addNotification = NotificationRepository.use((notifications) =>
    notifications.add(toNotificationInput(mail), false, 1)
);

const configOf = (resendInterval?: unknown) => toNotificationInput({ ...mail, resendInterval }).config;

describe("user resource storage injection", () => {
    test("keeps API keys and user resources isolated, including list emissions", async () => {
        const first = await createStore();
        const second = await createStore();
        const repositories = makeRepositories(first);
        const emissions: Array<[string, ...Array<unknown>]> = [];
        const io = {
            to: () => ({
                emit: (event: string, ...payload: ReadonlyArray<unknown>) => emissions.push([event, ...payload]),
            }),
        };

        try {
            const key = await repositories.runPromise(addKey("first"));
            await makeRepositories(second).runPromise(addKey("second"));
            const proxy = await repositories.runPromise(addProxy);
            const notification = await repositories.runPromise(addNotification);
            const docker = await repositories.runPromise(
                DockerHostRepository.use((hosts) =>
                    hosts.add({ name: "docker", dockerDaemon: "/var/run/docker.sock", dockerType: "socket" }, 1)
                )
            );
            const browser = await repositories.runPromise(
                RemoteBrowserRepository.use((browsers) =>
                    browsers.add({ name: "browser", url: "https://browser.example" }, 1)
                )
            );

            await Promise.all([
                repositories.runPromise(sendAPIKeyList(io, 1)),
                repositories.runPromise(sendProxyList(io, 1)),
                repositories.runPromise(sendNotificationList(io, 1)),
                repositories.runPromise(sendDockerHostList(io, 1)),
                repositories.runPromise(sendRemoteBrowserList(io, 1)),
            ]);

            expect(emissions).toEqual(
                expect.arrayContaining([
                    ["apiKeyList", [expect.objectContaining({ id: key, name: "first" })]],
                    ["proxyList", [expect.objectContaining({ id: proxy, host: "proxy.example" })]],
                    ["notificationList", [expect.objectContaining({ id: notification, name: "mail" })]],
                    ["dockerHostList", [expect.objectContaining({ id: docker, name: "docker" })]],
                    ["remoteBrowserList", [expect.objectContaining({ id: browser, name: "browser" })]],
                ])
            );
            expect(await second.getCell("SELECT COUNT(*) FROM api_key")).toBe(1);
            expect(await second.getCell("SELECT COUNT(*) FROM proxy")).toBe(0);
            expect(await second.getCell("SELECT COUNT(*) FROM notification")).toBe(0);
            expect(await second.getCell("SELECT COUNT(*) FROM docker_host")).toBe(0);
            expect(await second.getCell("SELECT COUNT(*) FROM remote_browser")).toBe(0);
        } finally {
            await first.close();
            await second.close();
        }
    });

    test("enforces resource ownership through the injected store", async () => {
        const store = await createStore();
        const repositories = makeRepositories(store);

        try {
            const proxy = await repositories.runPromise(addProxy);
            const notification = await repositories.runPromise(addNotification);

            await expect(resolveCoreHttpProxy(store, "http", proxy, 2, false)).rejects.toThrow("unavailable");
            await expect(
                repositories.runPromise(NotificationRepository.use((service) => service.delete(notification, 2)))
            ).rejects.toThrow("not found");
            await expect(
                repositories.runPromise(ProxyRepository.use((service) => service.delete(proxy, 2)))
            ).rejects.toThrow("not found");
        } finally {
            await store.close();
        }
    });

    test("stores and validates notification resend cadence in its config", () => {
        expect(JSON.parse(configOf("30"))).toEqual({ ...mail, resendInterval: 30, applyExisting: false });
        expect(JSON.parse(configOf())).toMatchObject({ resendInterval: 0 });

        for (const value of [
            "",
            " ",
            "bogus",
            Number.NaN,
            Infinity,
            -1,
            0.5,
            Number.MAX_SAFE_INTEGER + 1,
            null,
            true,
            [5],
        ]) {
            expect(() => configOf(value)).toThrow("Resend interval must be a non-negative integer number of minutes");
        }
    });
});
