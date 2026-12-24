import { defaultTimeout } from "@/server/http-client";
import { DeliveryError } from "@/server/notification-error";

// How long a delivery may still take once the server stops.
const STOP_GRACE = 10_000;
// Of a longer line only the start is kept. It is too long to be shown anyway.
const MAX_LINE = 2000;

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

/** What Apprise said about a problem. Only this is kept of its output, which has no limit. */
interface Report {
    /** The line in which Apprise says what went wrong. */
    problem?: string;
    hasError: boolean;
}

async function readReport(reader: ReadableStreamDefaultReader<Uint8Array>, report: Report) {
    const decoder = new TextDecoder();
    let line = "";
    let isRest = false;
    const inspect = () => {
        report.hasError ||= line.includes("ERROR");
        if (!isRest && report.problem === undefined && /\b(WARNING|ERROR|CRITICAL)\b/.test(line)) {
            report.problem = line.slice(0, MAX_LINE);
        }
    };
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
        const [first = "", ...others] = decoder.decode(part.value, { stream: true }).split("\n");
        line += first;
        for (const next of others) {
            inspect();
            line = next;
            isRest = false;
        }
        if (line.length > MAX_LINE) {
            inspect();
            // Enough to find a word that the cut divides.
            line = line.slice(-8);
            isRest = true;
        }
    }
    inspect();
}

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
    const readers = [program.stdout.getReader(), program.stderr.getReader()];
    let hasExited = false;
    let wasEnded = false;
    const end = () => {
        // After the exit, the number of the group may belong to another one.
        if (!hasExited) {
            wasEnded = true;
            killGroup(program.pid);
        }
        // A helper that left the group can keep the output open.
        for (const reader of readers) {
            // A stream that has failed refuses, and then there is nothing to give up.
            reader.cancel().catch(() => {});
        }
    };
    signal.addEventListener("abort", end, { once: true });
    const report: Report = { hasError: false };
    try {
        const exited = program.exited.then((code) => {
            hasExited = true;
            // Now, while the number is still its own: a helper that stays would keep the output open.
            // An end has killed the group already, and no process of it can start another after that.
            if (!wasEnded) {
                killGroup(program.pid);
            }
            return code;
        });
        const [code] = await Promise.all([exited, ...readers.map((reader) => readReport(reader, report))]);

        if (code !== 0 && wasEnded) {
            throw new DeliveryError(
                timeout.aborted ? "Apprise did not finish in time" : "Apprise was ended because the server stops"
            );
        }
        if (program.signalCode) {
            throw new DeliveryError(`Apprise was ended by ${program.signalCode}`, report.problem);
        }
        if (code !== 0) {
            throw new DeliveryError(`Apprise failed with exit code ${code}`, report.problem);
        }
        if (report.hasError) {
            throw new DeliveryError("Apprise reported an error", report.problem);
        }
    } finally {
        signal.removeEventListener("abort", end);
        end();
    }
}
