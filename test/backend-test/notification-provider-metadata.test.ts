import { describe, test, expect } from "bun:test";
import {
    genericNotificationFormTypes,
    notificationFormSchemas,
} from "@/components/notifications/notification-form-schemas";
import {
    NOTIFICATION_PROVIDER_CATEGORIES,
    NOTIFICATION_PROVIDER_REGISTRY,
    buildNotificationNameList,
    getNotificationProviderModuleMap,
} from "@/notification-provider-metadata";
import { OPTIONAL_NOTIFICATION_PROVIDERS } from "@/server/notification-provider-registry";

describe("notification provider metadata", () => {
    test("registry keys match server provider list and frontend forms", () => {
        const registryKeys = Object.keys(NOTIFICATION_PROVIDER_REGISTRY).sort();
        const serverKeys = [...OPTIONAL_NOTIFICATION_PROVIDERS].sort();
        const moduleMapKeys = Object.keys(getNotificationProviderModuleMap()).sort();

        expect(registryKeys).toEqual(serverKeys);
        expect(registryKeys).toEqual(moduleMapKeys);
        // notifications/index.ts maps the same provider keys (lazy-loaded); verified at build time.
    });

    test("schema-driven form IDs use canonical provider IDs", () => {
        const metadataKeys = new Set(Object.keys(NOTIFICATION_PROVIDER_REGISTRY));
        const serverKeys = new Set(OPTIONAL_NOTIFICATION_PROVIDERS);

        expect(
            Object.entries(notificationFormSchemas).filter(([providerID, schema]) => schema.id !== providerID)
        ).toEqual([]);
        expect(genericNotificationFormTypes.filter((providerID) => !metadataKeys.has(providerID))).toEqual([]);
        expect(genericNotificationFormTypes.filter((providerID) => !serverKeys.has(providerID))).toEqual([]);
    });

    test("every provider has a display label and at least one category", () => {
        const categoryIds = new Set(NOTIFICATION_PROVIDER_CATEGORIES.map((category) => category.id));

        for (const [providerKey, meta] of Object.entries(NOTIFICATION_PROVIDER_REGISTRY)) {
            expect(meta.module).toBeTruthy();
            expect("label" in meta ? meta.label : meta.labelKey).toBeTruthy();
            expect(meta.categories.length).toBeGreaterThan(0);
            for (const category of meta.categories) {
                expect(categoryIds.has(category)).toBe(true);
            }
            expect(providerKey).toBeTruthy();
        }
    });

    test("buildNotificationNameList groups providers by category", () => {
        const groups = buildNotificationNameList((key: string) => key);

        for (const category of NOTIFICATION_PROVIDER_CATEGORIES) {
            expect(groups[category.id]).toBeTruthy();
        }

        expect(groups.universal).toHaveProperty("apprise", "apprise");
        expect(groups.chatPlatforms).toHaveProperty("telegram", "Telegram");
        expect(groups.pushServices).toHaveProperty("gorush", "Gorush");
        expect(groups.incidentManagement).not.toHaveProperty("gorush");
    });
});
