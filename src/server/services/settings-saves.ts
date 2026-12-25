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
        /**
         * Brings the system service nscd in line with the stored setting, one save after another. The setting has to be
         * read in here: a later save can already have stored and applied another one.
         */
        inServiceTurn<A, E, R>(apply: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
    }
>()("iglo.monitor/services/SettingsSaves") {
    static readonly layer = Layer.effect(
        SettingsSaves,
        Effect.gen(function* () {
            const gate = yield* DatabaseMaintenance;
            const makeTurn = Effect.map(
                Semaphore.make(1),
                (turn) =>
                    <A, E, R>(work: Effect.Effect<A, E, R>) =>
                        Effect.acquireUseRelease(
                            gate.outside(turn.take(1)),
                            () => work,
                            () => turn.release(1)
                        )
            );
            return SettingsSaves.of({ inTurn: yield* makeTurn, inServiceTurn: yield* makeTurn });
        })
    );
}
