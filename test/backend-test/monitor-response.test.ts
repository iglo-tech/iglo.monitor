// @ts-nocheck

import { describe, test, expect } from "bun:test";
import { decodeResponse, newMonitor } from "@/../test/monitors";
import { RESPONSE_BODY_LENGTH_DEFAULT } from "@/constants";

describe("Monitor response saving", () => {
    test("getSaveResponse and getSaveErrorResponse parse booleans", () => {
        const monitor = newMonitor({ save_response: 1, save_error_response: 0 });

        expect(monitor.getSaveResponse()).toBe(true);
        expect(monitor.getSaveErrorResponse()).toBe(false);
    });

    test("saveResponseData stores and truncates response", async () => {
        const monitor = newMonitor({ response_max_length: 5 });

        const model = {};
        await monitor.saveResponseData(model, "abcdef");

        expect(await decodeResponse(model.response)).toBe("abcde... (truncated)");
    });

    test("saveResponseData stringifies objects", async () => {
        const monitor = newMonitor({ response_max_length: RESPONSE_BODY_LENGTH_DEFAULT });

        const model = {};
        await monitor.saveResponseData(model, { ok: true });

        expect(await decodeResponse(model.response)).toBe(JSON.stringify({ ok: true }));
    });
});
