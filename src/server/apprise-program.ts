import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { DeliveryError } from "@/server/notification-error";
import { failDelivery } from "@/server/notifications/delivery-failed";

// Of a longer line only the start is kept. It is too long to be shown anyway.
const MAX_LINE = 2000;

// oxlint-disable-next-line iglo/no-global-state -- The exit of the process, which is the same for every delivery.
const processExit = new AbortController();
// An exit without a regular stop interrupts no delivery.
process.once("exit", () => processExit.abort());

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

const orFail = <A, R>(effect: Effect.Effect<A, Cause.UnknownError, R>) =>
    Effect.catch(effect, ({ cause }) => failDelivery(cause));

const readReport = (reader: ReadableStreamDefaultReader<Uint8Array>, report: Report) =>
    Effect.tryPromise(async () => {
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
    });

function start(executable: string, args: ReadonlyArray<string>) {
    // Its own process group, so that its helpers can be ended with it.
    const program = Bun.spawn([executable, ...args], {
        // oxlint-disable-next-line iglo/no-process-env -- The program gets the environment as it is now.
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
    processExit.signal.addEventListener("abort", end, { once: true });
    const exit = Effect.tryPromise(async () => {
        const code = await program.exited;
        hasExited = true;
        // Now, while the number is still its own: a helper that stays would keep the output open.
        // An end has killed the group already, and no process of it can start another after that.
        if (!wasEnded) {
            killGroup(program.pid);
        }
        return { code, signal: program.signalCode, wasEnded };
    });
    return { readers, exit, end };
}

const findApprise = Effect.suspend(() => {
    // `Bun.spawn` would search the `PATH` of the start.
    // oxlint-disable-next-line iglo/no-process-env -- The same environment as the program gets.
    const executable = Bun.which("apprise", { PATH: process.env.PATH ?? "" });
    return executable ? Effect.succeed(executable) : failDelivery(new DeliveryError("Apprise is not installed"));
});

interface Exit {
    readonly code: number;
    readonly signal: string | null;
    readonly wasEnded: boolean;
}

function findProblem({ code, signal, wasEnded }: Exit, { problem, hasError }: Report) {
    if (code !== 0 && wasEnded) {
        return new DeliveryError("Apprise did not finish in time");
    }
    if (signal) {
        return new DeliveryError(`Apprise was ended by ${signal}`, problem);
    }
    if (code !== 0) {
        return new DeliveryError(`Apprise failed with exit code ${code}`, problem);
    }
    return hasError ? new DeliveryError("Apprise reported an error", problem) : null;
}

/**
 * Runs `apprise` and fails unless it says that the message was delivered. An interruption ends the program and
 * everything that it started. So does the limit in milliseconds, but the exit code still decides: a program that has
 * succeeded can have left a helper that keeps its output open.
 */
export const runApprise = Effect.fnUntraced(function* (args: ReadonlyArray<string>, limit: number) {
    const executable = yield* findApprise;
    const { readers, exit, end } = yield* Effect.acquireRelease(
        orFail(Effect.try(() => start(executable, args))),
        ({ end }) =>
            Effect.sync(() => {
                processExit.signal.removeEventListener("abort", end);
                end();
            })
    );
    yield* Effect.forkScoped(Effect.andThen(Effect.sleep(limit), Effect.sync(end)));

    const report: Report = { hasError: false };
    const readings = readers.map((reader) => readReport(reader, report));
    const [exited] = yield* orFail(Effect.all([exit, ...readings], { concurrency: "unbounded" }));
    const problem = findProblem(exited, report);
    yield* problem ? failDelivery(problem) : Effect.void;
}, Effect.scoped);
