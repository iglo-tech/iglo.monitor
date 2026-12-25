import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

/** Makes the changes of one thing, such as a monitor, wait for each other. Changes of different things never wait. */
export function makeTurns() {
    /** The end of the last change of each thing that has one waiting or running. */
    const lastChanges = new Map<number, Deferred.Deferred<void>>();

    return {
        /** The things that have a change waiting or running. */
        ids: () => lastChanges.keys(),
        /**
         * Runs a change after the earlier ones of the same thing. The turn is taken when the effect starts. It cannot
         * be interrupted: the next change would otherwise start while the one before this still runs.
         */
        inTurn: <A, E, R>(id: number, change: Effect.Effect<A, E, R>) =>
            Effect.uninterruptible(
                Effect.suspend(() => {
                    const previous = lastChanges.get(id);
                    const end = Deferred.makeUnsafe<void>();
                    lastChanges.set(id, end);
                    const finish = Effect.suspend(() => {
                        if (lastChanges.get(id) === end) {
                            lastChanges.delete(id);
                        }
                        return Deferred.succeed(end, undefined);
                    });
                    const work = previous ? Effect.andThen(Deferred.await(previous), change) : change;
                    return Effect.ensuring(work, finish);
                })
            ),
    };
}
