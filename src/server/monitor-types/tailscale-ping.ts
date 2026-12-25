import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import { runCommand } from "@/server/command";
import { CheckError, checkError } from "@/server/connection-error";
import { checkFailed } from "@/server/monitor-types/check";
import type { MonitorCheck } from "@/server/monitor-types/check";

const TailscaleSettings = Schema.Struct({ hostname: Schema.Unknown, timeout: Schema.Number });

const NO_OUTPUT = "No output from Tailscale ping";

/** Reads the first line of `tailscale ping` that says something. Returns what went wrong instead of the findings. */
function readOutput(output: string) {
    const line = output.split("\n").find((text) => text !== "");
    if (line === undefined) {
        return new CheckError(NO_OUTPUT);
    }
    if (line.includes("pong from")) {
        // A pong is up, also if it does not say how long it took.
        const time = Number.parseInt(line.split(" in ")[1] ?? "", 10);
        return { status: UP, msg: "OK", ...(!Number.isNaN(time) && { ping: time }) };
    }
    if (line.includes("timed out")) {
        return checkError`Ping timed out: "${line}"`;
    }
    if (line.includes("no matching peer")) {
        return checkError`Nonexistant or inaccessible due to ACLs: "${line}"`;
    }
    if (line.includes("is local Tailscale IP")) {
        return checkError`Tailscale only works if used on other machines: "${line}"`;
    }
    return checkError`Unexpected output: "${line}"`;
}

const pingPeer = Effect.fnUntraced(function* (hostname: string, timeout: number) {
    const result = yield* runCommand("tailscale", ["ping", "--c", "1", hostname], timeout).pipe(
        Effect.mapError(({ cause }) => cause)
    );
    if (result.stderr && result.code !== 0) {
        return yield* Effect.fail(checkError`Error in output: ${result.stderr}`);
    }
    const read = result.stdout ? readOutput(result.stdout) : new CheckError(NO_OUTPUT);
    return read instanceof CheckError ? yield* Effect.fail(read) : read;
});

/** Asks Tailscale whether a peer of the tailnet answers. */
export const tailscalePingCheck: MonitorCheck<typeof TailscaleSettings.Type> = {
    config: TailscaleSettings,
    check: ({ hostname, timeout }) =>
        pingPeer(String(hostname), timeout * 1000).pipe(
            Effect.mapError((error) => {
                const name = error instanceof Error ? error.name : "Error";
                return checkFailed(checkError`Error checking Tailscale ping: ${name}: ${error}`);
            })
        ),
};
