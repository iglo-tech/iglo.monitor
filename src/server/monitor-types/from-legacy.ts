import * as Effect from "effect/Effect";
import { UP } from "@/constants";
import { CheckError } from "@/server/connection-error";
import type { CheckFindings } from "@/server/monitor-record";
import { CheckFailed } from "@/server/monitor-types/check";
import { errorMessage } from "@/server/services/error-message";

/**
 * A monitor type that fills in the beat that it is given. It goes away with the last one, in the cleanup of #113.
 */
export interface LegacyMonitorType<Arguments extends ReadonlyArray<unknown>> {
    readonly allowCustomStatus?: boolean;
    check(...args: Arguments): Promise<void>;
}

/** What such a type has written, also if it failed after that. */
function findingsOf({ status, msg, ping, response }: CheckFindings): CheckFindings {
    return {
        status,
        ...(msg !== undefined && { msg }),
        ...(ping !== undefined && { ping }),
        ...(response !== undefined && { response }),
    };
}

/** Runs the check of such a type, which gets `beat` among its arguments. */
export const fromLegacy = <Arguments extends ReadonlyArray<unknown>>(
    type: LegacyMonitorType<Arguments>,
    beat: CheckFindings,
    args: Arguments
): Effect.Effect<CheckFindings, CheckFailed> => {
    const failed = (cause: unknown) =>
        new CheckFailed({ message: errorMessage(cause), cause, findings: findingsOf(beat) });
    return Effect.tryPromise({ try: () => type.check(...args), catch: failed }).pipe(
        Effect.flatMap(() =>
            type.allowCustomStatus || beat.status === UP
                ? Effect.succeed(findingsOf(beat))
                : Effect.fail(
                      failed(
                          new CheckError(
                              "The monitor implementation is incorrect, non-UP error must throw error inside check()"
                          )
                      )
                  )
        )
    );
};
