import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import type { ManagedRuntime } from "effect/ManagedRuntime";
import * as Semaphore from "effect/Semaphore";

/** Keeps ordinary database work apart from maintenance, such as a cleanup, that must run alone. */
export class DatabaseMaintenance extends Context.Service<
    DatabaseMaintenance,
    {
        /**
         * Runs ordinary work, which may overlap with other ordinary work. It first waits until no maintenance runs or
         * waits. Work that a request or maintenance may stop must be interruptible while it waits here: the maintenance,
         * or a request that it waits for, may be waiting for that work to stop.
         */
        run<A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
        /**
         * For ordinary work that has to wait for something else: maintenance may run during `wait`, so `wait` must not
         * use the database. Afterwards the work goes on once no maintenance runs or waits, and has to read again what
         * maintenance may have changed. Only for a call inside `run`.
         */
        outside<A, E, R>(wait: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
        /**
         * Runs maintenance alone: after the ordinary work that has started and the maintenance that was queued before,
         * and before all ordinary work that comes later. Calling it inside `run` or `maintain` waits forever.
         */
        maintain<A, E, R>(maintenance: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
        /**
         * For the end of the process: lets nothing more in, and ends once everything that has started and all queued
         * maintenance is done. What comes later waits until the disposal of the services interrupts it.
         */
        readonly finish: Effect.Effect<void>;
    }
>()("iglo.monitor/DatabaseMaintenance") {
    static readonly layer = Layer.effect(
        DatabaseMaintenance,
        Effect.gen(function* () {
            const gate = yield* Latch.make(true);
            const idle = yield* Latch.make(true);
            const turn = yield* Semaphore.make(1);
            let working = 0;
            let queued = 0;

            // One step, because the scheduler may let maintenance close the gate between two.
            const enter = () => {
                working += 1;
                idle.closeUnsafe();
            };
            const tryEnter = Effect.sync(() => {
                if (!gate.isOpen()) {
                    return false;
                }
                enter();
                return true;
            });
            const leave = Effect.sync(() => {
                working -= 1;
                if (working === 0) {
                    idle.openUnsafe();
                }
            });
            /** An interrupted fiber does not wait, but `run` still counts it out. */
            const enterAgain = Effect.gen(function* () {
                while (!(yield* tryEnter)) {
                    if (Exit.isFailure(yield* Effect.exit(Effect.interruptible(gate.await)))) {
                        enter();
                        return;
                    }
                }
            });
            const close = Effect.sync(() => {
                queued += 1;
                gate.closeUnsafe();
            });
            const reopen = Effect.sync(() => {
                queued -= 1;
                if (queued === 0) {
                    gate.openUnsafe();
                }
            });

            return {
                run: (work) =>
                    Effect.uninterruptibleMask((restore) =>
                        Effect.gen(function* () {
                            // Maintenance may close the gate again before this fiber gets its turn.
                            while (!(yield* tryEnter)) {
                                yield* restore(gate.await);
                            }
                            return yield* Effect.ensuring(restore(work), leave);
                        })
                    ),
                outside: (wait) =>
                    Effect.uninterruptibleMask((restore) =>
                        Effect.andThen(leave, Effect.ensuring(restore(wait), enterAgain))
                    ),
                maintain: (maintenance) =>
                    Effect.uninterruptibleMask((restore) =>
                        Effect.andThen(
                            close,
                            Effect.ensuring(restore(turn.withPermit(Effect.andThen(idle.await, maintenance))), reopen)
                        )
                    ),
                finish: Effect.andThen(close, Effect.andThen(turn.take(1), idle.await)),
            };
        })
    );
}

type Operation<T> = () => Promise<T> | T;

/**
 * A rejection is a defect here, so that it reaches the Promise caller unchanged, whatever it is. Interruption cannot stop
 * a Promise. The gate has to wait for it, or the database would be closed while the operation still uses it.
 */
const fromOperation = <T>(operation: Operation<T>) => Effect.uninterruptible(Effect.promise(async () => operation()));

/** The same gate for Promise code that is not rewritten yet (#112, #114, #116). */
export class DatabaseMaintenanceCoordinator {
    readonly #runtime: ManagedRuntime<DatabaseMaintenance, unknown>;

    constructor(runtime: ManagedRuntime<DatabaseMaintenance, unknown>) {
        this.#runtime = runtime;
    }

    run<T>(operation: Operation<T>): Promise<T> {
        return this.#runtime.runPromise(DatabaseMaintenance.use((gate) => gate.run(fromOperation(operation))));
    }

    maintain<T>(operation: Operation<T>): Promise<T> {
        return this.#runtime.runPromise(DatabaseMaintenance.use((gate) => gate.maintain(fromOperation(operation))));
    }

    finish(): Promise<void> {
        return this.#runtime.runPromise(DatabaseMaintenance.use((gate) => gate.finish));
    }

    /** Like `run`, but gives up with null if the signal aborts first. An operation that has started runs to its end. */
    runUnlessAborted<T>(signal: AbortSignal, operation: Operation<T>): Promise<T | null> {
        let outcome: Exit.Exit<T | null> = Exit.succeed(null);
        // Checked again in the step that starts the operation, because the signal may abort just before it.
        const start = () => (signal.aborted ? null : operation());
        const work = Effect.map(Effect.exit(fromOperation(start)), (exit) => {
            outcome = exit;
        });
        const aborted = Effect.callback<void>((resume) => {
            const abort = () => resume(Effect.void);
            if (signal.aborted) {
                abort();
                return Effect.void;
            }
            signal.addEventListener("abort", abort);
            return Effect.sync(() => signal.removeEventListener("abort", abort));
        });
        // The race interrupts the wait at the gate and waits for the work if that has started.
        const run = DatabaseMaintenance.use((gate) =>
            Effect.raceFirst(gate.run(Effect.uninterruptible(work)), aborted)
        );
        return this.#runtime.runPromise(
            Effect.andThen(
                run,
                Effect.suspend(() => outcome)
            )
        );
    }
}
