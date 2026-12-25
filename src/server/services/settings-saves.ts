import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { refuseAsBusy } from "@/server/services/auth-limits";
import type { ServerBusy } from "@/server/services/auth-limits";
import { logModule } from "@/server/services/logging";

/** Longer than a save takes, also one that waits for the check of a password or resets the browser. */
const LONGEST_TURN = "30 seconds";

/** Saves the settings of all clients one after another, in the order in which they arrive. */
export class SettingsSaves extends Context.Service<
    SettingsSaves,
    {
        /**
         * Runs a save with its checks when the ones before it are done. The wait does not hold up the maintenance of the
         * database. A save before this one may itself wait for that.
         *
         * A save that hangs loses its turn after 30 seconds, so that the next ones go on. It must run `checkTurn` directly
         * before it stores something, because a later save can be stored by then.
         */
        inTurn<A, E, R>(
            save: (checkTurn: Effect.Effect<void, ServerBusy>) => Effect.Effect<A, E, R>
        ): Effect.Effect<A, E, R>;
    }
>()("iglo.monitor/services/SettingsSaves") {
    static readonly layer = Layer.effect(
        SettingsSaves,
        Effect.gen(function* () {
            const gate = yield* DatabaseMaintenance;
            const turns = yield* Semaphore.make(1);

            return SettingsSaves.of({
                inTurn: (save) =>
                    Effect.suspend(() => {
                        let hasTurn = false;
                        const take = Effect.andThen(
                            turns.take(1),
                            Effect.sync(() => {
                                hasTurn = true;
                            })
                        );
                        const giveBack = Effect.suspend(() => {
                            if (!hasTurn) {
                                return Effect.void;
                            }
                            hasTurn = false;
                            return turns.release(1);
                        });
                        const checkTurn = Effect.suspend(() => (hasTurn ? Effect.void : refuseAsBusy));
                        const endLongTurn = Effect.logWarning(
                            "A save of the settings hangs. The next ones go on."
                        ).pipe(
                            Effect.annotateLogs(logModule("settings")),
                            Effect.andThen(giveBack),
                            Effect.delay(LONGEST_TURN)
                        );
                        return Effect.acquireUseRelease(
                            gate.outside(take),
                            () =>
                                Effect.acquireUseRelease(
                                    Effect.forkChild(endLongTurn),
                                    () => save(checkTurn),
                                    Fiber.interrupt
                                ),
                            () => giveBack
                        );
                    }),
            });
        })
    );
}
