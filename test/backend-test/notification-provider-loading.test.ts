/* oxlint-disable typescript/await-thenable -- Bun's types do not say that a `rejects` matcher returns a promise. */
import { describe, test, expect, spyOn } from "bun:test";
import * as Effect from "effect/Effect";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getNotificationProviderModuleMap, NOTIFICATION_PROVIDER_REGISTRY } from "@/notification-provider-metadata";
import { OPTIONAL_NOTIFICATION_PROVIDERS } from "@/server/notification-provider-registry";
import { Notification } from "@/server/notification";
import { fakeProvider, testRegistry } from "@/../test/notification-registry";

const createRegistry = (runtime: string) =>
    testRegistry({ loaders: { test: async () => ({ default: fakeProvider("test", () => runtime) }) } });

describe("notification provider compile-safe loading", () => {
    test("every metadata provider loads through the runtime registry", async () => {
        const moduleMap = getNotificationProviderModuleMap();
        const providers = testRegistry();
        const registryKeys = Object.keys(NOTIFICATION_PROVIDER_REGISTRY).sort();

        expect([...OPTIONAL_NOTIFICATION_PROVIDERS].sort()).toEqual(registryKeys);

        for (const name of Object.keys(moduleMap)) {
            const provider = await providers.get(name);
            expect(provider?.name).toBe(name);
            expect(typeof provider?.send).toBe("function");
        }

        expect(providers.getLoadedProviders().sort()).toEqual(registryKeys);
    });

    test("compiled artifact loads every monitor and notification provider factory", async () => {
        const registryKeys = Object.keys(NOTIFICATION_PROVIDER_REGISTRY);
        const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-loader-smoke-"));
        const outputPath = path.join(outputDir, "loader-smoke");

        try {
            const build = await Bun.build({
                entrypoints: [path.join(import.meta.dirname, "compiled-loader-smoke.ts")],
                compile: { outfile: outputPath },
                external: ["chromium-bidi/*", "deasync"],
                define: { "process.env.NODE_ENV": JSON.stringify("production") },
                minify: true,
            });
            expect(build.success).toBe(true);

            const smoke = Bun.spawn([outputPath], { stdout: "pipe", stderr: "pipe" });
            const [stdout, stderr] = await Promise.all([
                new Response(smoke.stdout).text(),
                new Response(smoke.stderr).text(),
            ]);
            expect(await smoke.exited, stderr).toBe(0);

            const result = JSON.parse(stdout.trim());
            expect(result.monitors).toBeGreaterThan(0);
            expect(result.notificationProviders).toBe(registryKeys.length);
            expect(result.optionalStartup).toEqual({
                domain: "example.com",
                webpush: true,
            });
        } finally {
            fs.rmSync(outputDir, { recursive: true, force: true });
        }
    }, 120_000);

    test("Notification.send resolves smtp provider instead of missing-module error", async () => {
        const providers = testRegistry();
        const captured: Array<{ type: unknown; msg: string }> = [];
        const provider = await providers.get("smtp");
        if (provider === null) {
            throw new Error("The smtp provider is missing");
        }
        const send = spyOn(provider, "send").mockImplementation((notification, msg) => {
            captured.push({ type: notification.type, msg });
            return Promise.resolve("Sent Successfully.");
        });

        try {
            const result = await Notification.send(
                providers,
                {
                    type: "smtp",
                    name: "Email",
                    smtpHost: "localhost",
                    smtpPort: 25,
                    smtpFrom: "test@example.com",
                    smtpTo: "dest@example.com",
                },
                "iglo.monitor Test"
            );

            expect(result).toBe("Sent Successfully.");
            expect(captured).toEqual([{ type: "smtp", msg: "iglo.monitor Test" }]);
        } finally {
            send.mockRestore();
        }
    });

    test("unknown provider type returns null and Notification.send throws clearly", async () => {
        const providers = testRegistry();
        expect(await providers.get("definitely-not-a-provider")).toBeNull();

        await expect(
            Notification.send(
                providers,
                {
                    type: "definitely-not-a-provider",
                    name: "Broken",
                },
                "test"
            )
        ).rejects.toThrow("Notification type is not supported");
    });

    test.each([
        ["has no send()", { type: "test" }],
        ["has another type", { type: "other", send: () => Effect.succeed("Sent.") }],
        ["is missing", undefined],
    ])("refuses a provider that %s when it is loaded", async (_name, provider) => {
        // @ts-expect-error -- A provider module can break its type.
        const providers = testRegistry({ loaders: { test: async () => ({ default: provider }) } });
        await expect(providers.get("test")).rejects.toThrow('Invalid notification provider factory for "test"');
        expect(providers.getLoadedProviders()).toEqual([]);
    });

    test("Notification.send uses the provider registry passed by its runtime", async () => {
        const first = createRegistry("first");
        const second = createRegistry("second");

        expect(await Notification.send(first, { type: "test" }, "message")).toBe("first");
        expect(await Notification.send(second, { type: "test" }, "message")).toBe("second");
        expect(first.getLoadedProviders()).toEqual(["test"]);
        expect(second.getLoadedProviders()).toEqual(["test"]);
    });
});
