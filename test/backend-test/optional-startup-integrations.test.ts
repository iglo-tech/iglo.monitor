import { describe, expect, mock, test } from "bun:test";
import { getWebpushVapidPublicKey } from "@/server/webpush-vapid";

describe("optional startup integrations", () => {
    test("reuses an existing Web Push public key without loading web-push", async () => {
        const loadWebpush = mock(async () => {
            throw new Error("web-push should not load");
        });
        const settings = {
            get: async () => "existing-public-key",
            set: mock(async () => {}),
        };

        expect(await getWebpushVapidPublicKey(settings, loadWebpush)).toBe("existing-public-key");
        expect(loadWebpush).not.toHaveBeenCalled();
        expect(settings.set).not.toHaveBeenCalled();
    });

    test("loads web-push once to generate and persist missing VAPID keys", async () => {
        const writes: Array<[string, string]> = [];
        const generateVAPIDKeys = mock(() => ({ publicKey: "new-public-key", privateKey: "new-private-key" }));
        const loadWebpush = mock(async () => ({ default: { generateVAPIDKeys } }));
        const settings = {
            get: async () => undefined,
            set: async (key, value) => writes.push([key, value]),
        };

        expect(await getWebpushVapidPublicKey(settings, loadWebpush)).toBe("new-public-key");
        expect(loadWebpush).toHaveBeenCalledTimes(1);
        expect(generateVAPIDKeys).toHaveBeenCalledTimes(1);
        expect(writes).toEqual([
            ["webpushPublicVapidKey", "new-public-key"],
            ["webpushPrivateVapidKey", "new-private-key"],
        ]);
    });

    test("shares one VAPID key pair across concurrent missing-key requests", async () => {
        const writes: Array<[string, string]> = [];
        const generateVAPIDKeys = mock(() => ({ publicKey: "shared-public-key", privateKey: "shared-private-key" }));
        const loadWebpush = mock(async () => ({ default: { generateVAPIDKeys } }));
        const settings = {
            get: async () => undefined,
            set: async (key: string, value: string) => {
                await Bun.sleep(1);
                writes.push([key, value]);
            },
        };

        const keys = await Promise.all([
            getWebpushVapidPublicKey(settings, loadWebpush),
            getWebpushVapidPublicKey(settings, loadWebpush),
        ]);

        expect(keys).toEqual(["shared-public-key", "shared-public-key"]);
        expect(loadWebpush).toHaveBeenCalledTimes(1);
        expect(generateVAPIDKeys).toHaveBeenCalledTimes(1);
        expect(writes).toEqual([
            ["webpushPublicVapidKey", "shared-public-key"],
            ["webpushPrivateVapidKey", "shared-private-key"],
        ]);
    });
});
