import type { PlainBeat } from "@/server/monitor-record";
import { describe, test, expect } from "bun:test";
import { newMonitor } from "@/../test/monitors";
import { unpackResponse } from "@/server/stored-response";
import { RESPONSE_BODY_LENGTH_DEFAULT } from "@/constants";

describe("Monitor response saving", () => {
    test("getSaveResponse and getSaveErrorResponse parse booleans", () => {
        const monitor = newMonitor({ save_response: 1, save_error_response: 0 });

        expect(monitor.getSaveResponse()).toBe(true);
        expect(monitor.getSaveErrorResponse()).toBe(false);
    });

    test("saveResponseData stores and truncates response", async () => {
        const monitor = newMonitor({ response_max_length: 5 });

        const model: Pick<Partial<PlainBeat>, "response"> = {};
        await monitor.saveResponseData(model, "abcdef");

        expect(await unpackResponse(model.response)).toBe("abcde... (truncated)");
    });

    test("saveResponseData stringifies objects", async () => {
        const monitor = newMonitor({ response_max_length: RESPONSE_BODY_LENGTH_DEFAULT });

        const model: Pick<Partial<PlainBeat>, "response"> = {};
        await monitor.saveResponseData(model, { ok: true });

        expect(await unpackResponse(model.response)).toBe(JSON.stringify({ ok: true }));
    });

    test.each(["an old response", "", null, undefined])(
        "%j that was stored as it is stays as it is",
        async (stored) => {
            expect(await unpackResponse(stored)).toBe(stored);
        }
    );
});
