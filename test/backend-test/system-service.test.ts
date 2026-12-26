import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import { UP } from "@/constants";
import * as command from "@/server/command";
import { prepareCheck } from "@/server/monitor-types/check";
import { systemServiceCheck } from "@/server/monitor-types/system-service";

const check = prepareCheck(systemServiceCheck);
const checkService = (name: string, timeout = 5) => Effect.runPromise(check({ system_service_name: name, timeout }));

const runOn = (platform: NodeJS.Platform) =>
    Object.defineProperty(process, "platform", { value: platform, configurable: true });

describe("the system service check", () => {
    const originalPlatform = process.platform;
    let runCommand: ReturnType<typeof spyOn<typeof command, "runCommand">>;

    const answers = (code: number, stdout: string) =>
        runCommand.mockReturnValue(Effect.succeed({ code, stdout, stderr: "" }));

    beforeEach(() => {
        runOn("linux");
        runCommand = spyOn(command, "runCommand");
    });

    afterEach(() => {
        runOn(originalPlatform);
        runCommand.mockRestore();
    });

    test("is up for a running service", async () => {
        answers(0, "active\n");
        expect(await checkService("iglo-monitor.service", 2)).toEqual({
            status: UP,
            msg: "Service 'iglo-monitor.service' is running.",
        });
        expect(runCommand).toHaveBeenCalledWith("systemctl", ["is-active", "iglo-monitor.service"], 2000);
    });

    test("fails for a stopped service with what systemctl says", async () => {
        answers(3, "inactive\n");
        await expect(checkService("non-existent-service")).rejects.toThrow("inactive");
    });

    test("refuses a name with other characters and runs nothing", async () => {
        await expect(checkService("invalid&service;name")).rejects.toThrow("Invalid service name");
        expect(runCommand).not.toHaveBeenCalled();
    });

    test.each(["linux", "win32"] as const)("refuses a name that starts with a dash on %s", async (platform) => {
        runOn(platform);
        await expect(checkService("-dash")).rejects.toThrow("It must not start with a dash");
        expect(runCommand).not.toHaveBeenCalled();
    });

    test("fails on a platform without a service manager", async () => {
        runOn("darwin");
        await expect(checkService("test-service")).rejects.toThrow(/not supported/);
    });
});
