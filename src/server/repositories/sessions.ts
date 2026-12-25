import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { findsRow, FoundRow } from "@/server/repositories/stored-table";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";
import { genSecret } from "@/util/random";

const SecretRow = Schema.Struct({ value: Schema.Unknown });

const keyOf = (sessionID: string) => `session:${sessionID}`;

/**
 * The logins that are not ended yet, and the secret that signs their tokens. Both are rows of `setting`. A session ID
 * that is not a string, as an old token or a client without a session has it, belongs to no session.
 */
export class SessionRepository extends Context.Service<
    SessionRepository,
    {
        /** Starts a session and returns its ID. */
        start(userID: number): Effect.Effect<string, SqliteError>;
        has(sessionID: unknown, userID: number | null): Effect.Effect<boolean, SqliteError>;
        end(sessionID: unknown, userID: number | null): Effect.Effect<void, SqliteError>;
        endAll(userID: number): Effect.Effect<void, SqliteError>;
        /** The stored secret, or nothing in a new database. */
        readonly secret: Effect.Effect<{ readonly value: unknown } | undefined, SqliteError>;
        /** Returns the stored secret, or stores a new one if it is missing or empty. Two starts at once get the same. */
        readonly ensureSecret: Effect.Effect<{ readonly value: unknown; readonly isNew: boolean }, SqliteError>;
        /** Stores and returns a new secret, so that every token of before is refused. */
        readonly resetSecret: Effect.Effect<string, SqliteError>;
    }
>()("iglo.monitor/repositories/SessionRepository") {
    static readonly layer = Layer.effect(
        SessionRepository,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;

            const secret = Effect.map(
                sqlite.getAll(SecretRow, "SELECT value FROM setting WHERE key = 'jwtSecret'"),
                (rows): { readonly value: unknown } | undefined => rows[0]
            );
            const resetSecret = sqlite.transaction(
                Effect.gen(function* () {
                    const created = genSecret();
                    const replaced = yield* findsRow(
                        sqlite,
                        "UPDATE setting SET value = ? WHERE key = 'jwtSecret' RETURNING 1 AS found",
                        [created]
                    );
                    if (!replaced) {
                        yield* sqlite.exec("INSERT INTO setting (key, value) VALUES ('jwtSecret', ?)", [created]);
                    }
                    return created;
                })
            );

            return SessionRepository.of({
                start: Effect.fn("SessionRepository.start")(function* (userID: number) {
                    const id = crypto.randomUUID();
                    yield* sqlite.exec("INSERT INTO setting (key, value) VALUES (?, ?)", [keyOf(id), String(userID)]);
                    return id;
                }),
                has: Effect.fn("SessionRepository.has")(function* (sessionID: unknown, userID: number | null) {
                    if (typeof sessionID !== "string") {
                        return false;
                    }
                    const rows = yield* sqlite.getAll(
                        FoundRow,
                        "SELECT 1 AS found FROM setting WHERE key = ? AND value = ?",
                        [keyOf(sessionID), String(userID)]
                    );
                    return rows.length > 0;
                }),
                end: Effect.fn("SessionRepository.end")(function* (sessionID: unknown, userID: number | null) {
                    if (typeof sessionID === "string") {
                        yield* sqlite.exec("DELETE FROM setting WHERE key = ? AND value = ?", [
                            keyOf(sessionID),
                            String(userID),
                        ]);
                    }
                }),
                endAll: Effect.fn("SessionRepository.endAll")((userID: number) =>
                    sqlite.exec("DELETE FROM setting WHERE key LIKE 'session:%' AND value = ?", [String(userID)])
                ),
                secret: secret.pipe(Effect.withSpan("SessionRepository.secret")),
                ensureSecret: sqlite
                    .transaction(
                        Effect.gen(function* () {
                            const stored = yield* secret;
                            return stored?.value
                                ? { value: stored.value, isNew: false }
                                : { value: yield* resetSecret, isNew: true };
                        })
                    )
                    .pipe(Effect.withSpan("SessionRepository.ensureSecret")),
                resetSecret: resetSecret.pipe(Effect.withSpan("SessionRepository.resetSecret")),
            });
        })
    );
}
