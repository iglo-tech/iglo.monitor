import { describe, expect, spyOn, test } from "bun:test";
import { pingAsync } from "@/server/ping";
import * as processHelper from "@/server/process-helper";

describe("Server Utilities: pingAsync", () => {
    test.each([
        ["münchen.de", false, "xn--mnchen-3ya.de"],
        ["[::1]", true, "::1"],
        ["iglo-monitor-unresolvable.invalid", false, "iglo-monitor-unresolvable.invalid"],
    ] as const)("passes %s to ping in platform command-line form", async (input, ipv6, destination) => {
        const runCommand = spyOn(processHelper, "runCommand").mockResolvedValue({
            code: 0,
            signal: null,
            stdout: "time=1 ms",
            stderr: "",
        });
        try {
            await expect(pingAsync(input, ipv6, 1, "", true, 56, 1, 1)).resolves.toBe(1);
            expect(runCommand).toHaveBeenCalledTimes(1);
            expect(runCommand.mock.calls[0]?.[0]).toBe("ping");
            expect<string | undefined>(runCommand.mock.calls[0]?.[1]?.at(-1)).toBe(destination);
            if (ipv6 && process.platform === "linux") {
                expect<readonly string[] | undefined>(runCommand.mock.calls[0]?.[1]).toContain("-6");
            }
        } finally {
            runCommand.mockRestore();
        }
    });

    test.each([
        ["ping: Network is unreachable", "ping: Network is unreachable"],
        ["", "time=1 ms"],
    ])("rejects a failed ping with stderr %j", async (stderr, message) => {
        const runCommand = spyOn(processHelper, "runCommand").mockResolvedValue({
            code: 2,
            signal: null,
            stdout: "time=1 ms",
            stderr,
        });
        try {
            await expect(pingAsync("[::1]", true, 1, "", true, 56, 1, 1)).rejects.toThrow(message);
        } finally {
            runCommand.mockRestore();
        }
    });
});
