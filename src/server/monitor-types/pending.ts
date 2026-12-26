import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type { CheckFailed } from "@/server/monitor-types/check";
import { failed } from "@/server/monitor-types/connection";

/**
 * What a connection will have to say. Its events settle it, the first one that comes, and a connection that is cut
 * before anyone waits for it leaves nothing unhandled.
 */
export function pending<A>() {
    const outcome = Deferred.makeUnsafe<A, CheckFailed>();
    return {
        outcome: Deferred.await(outcome),
        succeed: (value: A) => void Deferred.doneUnsafe(outcome, Effect.succeed(value)),
        fail: (cause: unknown) => void Deferred.doneUnsafe(outcome, Effect.fail(failed(cause))),
    };
}
