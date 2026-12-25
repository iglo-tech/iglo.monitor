import { SQLiteError } from "bun:sqlite";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { logModule } from "@/server/services/logging";

const LOG_PAUSE_MS = 60_000;

/** Failures in a row of something that is tried again. */
export interface Attempts {
    readonly count: number;
    readonly loggedAt: number;
}

/** Whether another program holds the database. That is no mistake of this one. */
export const isDatabaseLocked = (error: unknown): boolean =>
    error instanceof Error &&
    ((error instanceof SQLiteError && /^SQLITE_(BUSY|LOCKED)/.test(error.code ?? "")) || isDatabaseLocked(error.cause));

/** Logs the first failure, and one a minute after it. A locked database takes one line, without a stack. */
export const countFailure = Effect.fnUntraced(
    function* (previous: Attempts | undefined, message: string, cause: Cause.Cause<unknown>) {
        const now = yield* Clock.currentTimeMillis;
        const count = (previous?.count ?? 0) + 1;
        if (previous && now - previous.loggedAt < LOG_PAUSE_MS) {
            return { count, loggedAt: previous.loggedAt };
        }
        yield* isDatabaseLocked(Cause.squash(cause))
            ? Effect.logError(`${message} Another program is using the database. It is tried again.`)
            : Effect.logError(`${message} It is tried again.`, cause);
        return { count, loggedAt: now };
    },
    Effect.annotateLogs(logModule("monitor"))
);
