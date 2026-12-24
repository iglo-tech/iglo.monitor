import { defaultTimeout } from "@/server/http-client";
import { DeliveryError } from "@/server/notification-error";

// How long a delivery may still take once the server stops.
const STOP_GRACE = 10_000;

// oxlint-disable-next-line iglo/no-global-state -- A stop of the server ends every running program, until #117 gives deliveries a scope.
const serverStop = new AbortController();
// A stop does not wait for every delivery, for example not for a test message.
process.once("exit", () => serverStop.abort());

/** Ends the programs that still deliver a while after this call, and those that would start later. */
export function endAppriseAtStop(grace = STOP_GRACE) {
    setTimeout(() => serverStop.abort(), grace).unref();
}

/** Kills the program and everything that it started. */
function killGroup(pid: number) {
    try {
        process.kill(-pid, "SIGKILL");
    } catch {
        // Nothing of the group runs anymore.
    }
}

/** The line in which Apprise says what went wrong. */
const problemIn = (output: string) => output.split("\n").find((line) => /\b(WARNING|ERROR|CRITICAL)\b/.test(line));

/** Runs `apprise` and throws unless it says that the message was delivered. */
export async function runApprise(args: Array<string>) {
    // `Bun.spawn` would search the `PATH` of the start.
    const executable = Bun.which("apprise", { PATH: process.env.PATH ?? "" });
    if (!executable) {
        throw new DeliveryError("Apprise is not installed");
    }
    const timeout = AbortSignal.timeout(defaultTimeout());
    const signal = AbortSignal.any([timeout, serverStop.signal]);
    if (signal.aborted) {
        throw new DeliveryError("The server stops, so Apprise was not started");
    }

    // Its own process group, so that its helpers can be ended with it.
    const program = Bun.spawn([executable, ...args], {
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
    });
    const kill = () => killGroup(program.pid);
    signal.addEventListener("abort", kill, { once: true });
    const output = Promise.all([new Response(program.stdout).text(), new Response(program.stderr).text()]);
    const code = await program.exited;
    signal.removeEventListener("abort", kill);
    // A helper that stays would keep the output open.
    kill();
    const text = (await output).join("\n");

    if (code !== 0 && signal.aborted) {
        throw new DeliveryError(
            timeout.aborted ? "Apprise did not finish in time" : "Apprise was ended because the server stops"
        );
    }
    if (program.signalCode) {
        throw new DeliveryError(`Apprise was ended by ${program.signalCode}`, problemIn(text));
    }
    if (code !== 0) {
        throw new DeliveryError(`Apprise failed with exit code ${code}`, problemIn(text));
    }
    if (text.includes("ERROR")) {
        throw new DeliveryError("Apprise reported an error", problemIn(text));
    }
}
