import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import { DatabaseMaintenance } from "@/server/database-maintenance";

/** Saves the settings of all clients one after another, in the order in which they arrive. */
export class SettingsSaves extends Context.Service<
    SettingsSaves,
    {
        /**
         * Runs the checks of a save and stores it once the saves before it are stored. The work that follows from the new
         * settings does not belong in here, because it can take long and would hold up the next saves. The wait does not
         * hold up the maintenance of the database. A save before this one may itself wait for that.
         */
        inTurn<A, E, R>(save: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
    }
>()("iglo.monitor/services/SettingsSaves") {
    static readonly layer = Layer.effect(
        SettingsSaves,
        Effect.gen(function* () {
            const gate = yield* DatabaseMaintenance;
            const turn = yield* Semaphore.make(1);
            return SettingsSaves.of({
                inTurn: (save) =>
                    Effect.acquireUseRelease(
                        gate.outside(turn.take(1)),
                        () => save,
                        () => turn.release(1)
                    ),
            });
        })
    );
}
