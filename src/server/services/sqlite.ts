import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { SQLiteStoreContract, SynchronousTransaction, TransactionMode } from "@/server/sqlite-store";
import { log } from "@/server/logger";
import { errorMessage } from "@/server/services/error-message";

export class SqliteError extends Schema.TaggedError<SqliteError>()("SqliteError", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

export const toSqliteError = (cause: unknown) => new SqliteError({ message: errorMessage(cause), cause });

type Store = Pick<SQLiteStoreContract, "exec" | "getAll" | "transact">;

/** The transaction that the current fiber runs in, with the store it belongs to. */
interface RunningTransaction {
    store: Store;
    transaction: SynchronousTransaction;
    mode: TransactionMode;
    afterCommit: Array<() => void>;
}
const CurrentTransaction = Context.Reference<RunningTransaction | null>(
    "iglo.monitor/services/Sqlite/CurrentTransaction",
    { defaultValue: () => null }
);

/** Runs an effect to its end without giving up the thread. An effect that has to wait is a bug and dies. */
const runWithoutWaiting = <A, E, R>(effect: Effect.Effect<A, E, R>, context: Context.Context<R>): Exit.Exit<A, E> => {
    const exit = Effect.runSyncExitWith(context)(effect);
    const defect = Exit.isFailure(exit) ? Cause.squash(exit.cause) : null;
    if (!Cause.isAsyncFiberError(defect)) {
        return exit;
    }
    defect.fiber.interruptUnsafe();
    return Exit.die(
        new Error(
            "A transaction cannot wait for anything, such as a direct call to the store. Do that work before or after it."
        )
    );
};

/** Row by row, because a schema for the whole list would be compiled again for every statement. */
const decodeAll = <A, I>(row: Schema.Codec<A, I>, rows: Array<unknown>): Effect.Effect<ReadonlyArray<A>> => {
    const decode = Schema.decodeUnknownResult(row);
    return Effect.sync(() => rows.map((value) => Result.getOrThrow(decode(value))));
};

function runAfterCommit(callback: () => void) {
    try {
        callback();
    } catch (error) {
        log.error("sqlite", `The work after a commit failed: ${errorMessage(error)}`);
    }
}

/** Access to `kuma.db`. A row that does not match its schema is a defect, so name only columns that the database guarantees. */
export class Sqlite extends Context.Service<
    Sqlite,
    {
        exec(sql: string, params?: Array<unknown>): Effect.Effect<void, SqliteError>;
        /** A table that does not exist has no rows, so an empty result does not prove that a write found nothing. */
        getAll<A, I>(
            row: Schema.Codec<A, I>,
            sql: string,
            params?: Array<unknown>
        ): Effect.Effect<ReadonlyArray<A>, SqliteError>;
        /**
         * Runs a statement whose rows decide what happens next, such as a write with `RETURNING`. It fails if a table
         * does not exist. A row that does not match its schema is a defect, which also undoes the write.
         */
        query<A, I>(
            row: Schema.Codec<A, I>,
            sql: string,
            params?: Array<unknown>
        ): Effect.Effect<ReadonlyArray<A>, SqliteError>;
        /**
         * Stores every write of the effect, including those of the services it calls, or none of them. Inside another
         * transaction it becomes a part of that one. The effect must not wait for anything else (docs/effect.md).
         */
        transaction<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | SqliteError, R>;
        /**
         * Runs several reads on one state of the database, in one step. Unlike `transaction` it takes no write lock, so it
         * does not wait for a write of another program. A write inside dies.
         */
        readTransaction<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | SqliteError, R>;
        /**
         * Runs the callback in one step with the commit of the whole transaction, so no other code sees the new rows
         * before it. It does not run if the writes are undone, and runs at once outside a transaction. Its failure is
         * only logged, because the writes stay.
         *
         * Two limits, for the next service that uses it: callbacks run in the order they were added, so one added before
         * a nested save still reads what that save has yet to drop from its cache; and a thrown value that cannot be
         * turned into text breaks the logging of the failure.
         */
        afterCommit(callback: () => void): Effect.Effect<void>;
        readonly inTransaction: Effect.Effect<boolean>;
    }
>()("iglo.monitor/services/Sqlite") {
    /** The Promise-based store has the one connection, which the modules that are not rewritten yet share. */
    static readonly layerFromStore = (store: Store) => {
        const runInside = <A>(
            current: RunningTransaction,
            inside: (transaction: SynchronousTransaction) => A,
            mode: TransactionMode = "read"
        ) => {
            // The other database would keep its write when this transaction fails.
            if (current.store !== store) {
                return Effect.die(new Error("A transaction cannot use another database. Do that before or after it."));
            }
            // It would fail at once whenever another program writes, instead of waiting for it.
            return current.mode === "read" && mode === "write"
                ? Effect.die(new Error("A read transaction cannot write"))
                : Effect.try({ try: () => inside(current.transaction), catch: toSqliteError });
        };

        const run = <A>(
            inside: (transaction: SynchronousTransaction) => A,
            outside: () => Promise<A>,
            mode?: TransactionMode
        ) =>
            Effect.flatMap(CurrentTransaction, (current) =>
                current === null
                    ? Effect.tryPromise({ try: outside, catch: toSqliteError })
                    : runInside(current, inside, mode)
            );

        const transactionFor = <A, E, R>(mode: TransactionMode, effect: Effect.Effect<A, E, R>) =>
            Effect.flatMap(Effect.context<R>(), (context) => {
                const afterCommit: RunningTransaction["afterCommit"] = [];
                const body = (transaction: SynchronousTransaction) => {
                    const exit = runWithoutWaiting(
                        Effect.provideService(effect, CurrentTransaction, { store, transaction, mode, afterCommit }),
                        context
                    );
                    return {
                        commit: Exit.isSuccess(exit),
                        result: exit,
                        afterCommit: () => afterCommit.forEach(runAfterCommit),
                    };
                };
                // Inside another transaction, the callbacks wait for the commit of that one.
                return Effect.tap(
                    Effect.flatten(
                        run(
                            (transaction) => transaction.nested(body),
                            () => store.transact(body, mode),
                            mode
                        )
                    ),
                    () =>
                        Effect.map(CurrentTransaction, (outer) => {
                            outer?.afterCommit.push(...afterCommit);
                        })
                );
            });

        const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>) => transactionFor("write", effect);

        return Layer.succeed(Sqlite, {
            exec: (sql, params) =>
                Effect.asVoid(
                    run<unknown>(
                        (transaction) => transaction.exec(sql, params),
                        () => store.exec(sql, params),
                        "write"
                    )
                ),
            getAll: (row, sql, params) =>
                run(
                    (transaction) => transaction.getAll(sql, params),
                    () => store.getAll(sql, params)
                ).pipe(Effect.flatMap((rows) => decodeAll(row, rows))),
            query: (row, sql, params) =>
                transaction(
                    Effect.flatMap(CurrentTransaction, (current) =>
                        current === null
                            ? Effect.die(new Error("The transaction of a query is missing"))
                            : runInside(current, (statements) => statements.query(sql, params))
                    ).pipe(Effect.flatMap((rows) => decodeAll(row, rows)))
                ),
            transaction,
            readTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => transactionFor("read", effect),
            afterCommit: (callback) =>
                Effect.map(CurrentTransaction, (current) => {
                    if (current === null) {
                        runAfterCommit(callback);
                    } else {
                        current.afterCommit.push(callback);
                    }
                }),
            inTransaction: Effect.map(CurrentTransaction, (current) => current !== null),
        });
    };
}
