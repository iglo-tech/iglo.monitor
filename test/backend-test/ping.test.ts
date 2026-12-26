import { describe, expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import { pingAsync } from "@/server/ping";

// The whole module, so that a test can replace its function.
const command = await import("@/server/command");

describe("Server Utilities: pingAsync", () => {
    test.each([
        ["münchen.de", false, "xn--mnchen-3ya.de"],
        ["[::1]", true, "::1"],
        ["iglo-monitor-unresolvable.invalid", false, "iglo-monitor-unresolvable.invalid"],
    ] as const)("passes %s to ping in platform command-line form", async (input, ipv6, destination) => {
        const runCommand = spyOn(command, "runCommand").mockReturnValue(
            Effect.succeed({ code: 0, stdout: "time=1 ms", stderr: "" })
        );
        try {
            await expect(
                Effect.runPromise(pingAsync(input, ipv6, { count: 1, deadline: 1, timeout: 1 }))
            ).resolves.toBe(1);
            expect(runCommand).toHaveBeenCalledTimes(1);
            expect(runCommand.mock.calls[0]?.[0]).toBe("ping");
            expect<string | undefined>(runCommand.mock.calls[0]?.[1]?.at(-1)).toBe(destination);
            if (ipv6 && process.platform === "linux") {
                expect<ReadonlyArray<string> | undefined>(runCommand.mock.calls[0]?.[1]).toContain("-6");
            }
        } finally {
            runCommand.mockRestore();
        }
    });

    test.each([
        ["ping: Network is unreachable", "ping: Network is unreachable"],
        ["", "time=1 ms"],
    ])("rejects a failed ping with stderr %j", async (stderr, message) => {
        const runCommand = spyOn(command, "runCommand").mockReturnValue(
            Effect.succeed({ code: 2, stdout: "time=1 ms", stderr })
        );
        try {
            const failed = Effect.runPromise(pingAsync("[::1]", true, { count: 1, deadline: 1, timeout: 1 }));
            await expect(failed).rejects.toThrow(message);
        } finally {
            runCommand.mockRestore();
        }
    });
});
