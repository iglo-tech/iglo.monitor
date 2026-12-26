import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import { runCommand } from "@/server/command";
import { CheckError, checkError } from "@/server/connection-error";
import { checkFailed } from "@/server/monitor-types/check";
import type { MonitorCheck } from "@/server/monitor-types/check";

const SystemServiceSettings = Schema.Struct({ system_service_name: Schema.Unknown, timeout: Schema.Number });

const MAX_OUTPUT = 200;

function trimOutput(output: string) {
    const trimmed = output.trim();
    return trimmed.length > MAX_OUTPUT ? `${trimmed.slice(0, MAX_OUTPUT)}...` : trimmed;
}

const running = (name: string) => ({ status: UP, msg: `Service '${name}' is running.` });

const run = (command: string, args: ReadonlyArray<string>, timeout: number) =>
    runCommand(command, args, timeout).pipe(Effect.mapError(({ cause }) => checkFailed(cause)));

const checkSystemd = Effect.fnUntraced(function* (name: string, timeout: number) {
    // Nothing that systemctl could take for a second name.
    if (!/^[a-zA-Z0-9._\-@]+$/.test(name)) {
        return yield* checkFailed(
            new CheckError("Invalid service name. Please use the internal Service Name (no spaces).")
        );
    }
    const result = yield* run("systemctl", ["is-active", name], timeout);
    if (result.code !== 0) {
        const output = trimOutput(result.stderr || result.stdout);
        return yield* checkFailed(output ? new Error(output) : checkError`Service '${name}' is not running.`);
    }
    return running(name);
});

const checkWindowsService = Effect.fnUntraced(function* (name: string, timeout: number) {
    // The name is part of the PowerShell command.
    if (!/^[A-Za-z0-9._-]+$/.test(name)) {
        return yield* checkFailed(
            new CheckError("Invalid service name. Only alphanumeric characters and '.', '_', '-' are allowed.")
        );
    }
    const result = yield* run(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-Command", `(Get-Service -Name '${name.replaceAll("'", "''")}').Status`],
        timeout
    );
    if (result.code !== 0 || result.stderr) {
        return yield* checkFailed(checkError`Service '${name}' is not running/found.`);
    }
    const output = trimOutput(result.stdout);
    return output === "Running" ? running(name) : yield* checkFailed(checkError`Service '${name}' is ${output}.`);
});

/** Whether a service of this machine runs, as systemd or the Windows service manager says. */
export const systemServiceCheck: MonitorCheck<typeof SystemServiceSettings.Type> = {
    config: SystemServiceSettings,
    check: Effect.fnUntraced(function* ({ system_service_name: stored, timeout }) {
        if (!stored) {
            return yield* checkFailed(new CheckError("Service Name is required."));
        }
        // The program that is asked would take it for an option.
        if (String(stored).startsWith("-")) {
            return yield* checkFailed(new CheckError("Invalid service name. It must not start with a dash."));
        }
        if (process.platform === "linux") {
            return yield* checkSystemd(String(stored), timeout * 1000);
        }
        if (process.platform === "win32") {
            return yield* checkWindowsService(String(stored), timeout * 1000);
        }
        return yield* checkFailed(checkError`System Service monitoring is not supported on ${process.platform}`);
    }),
};
