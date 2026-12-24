import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { findsRow, FoundRow, storedTable } from "@/server/repositories/stored-table";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

/** An account with its secrets, for the login only. Nothing of it but the ID and the name may reach a client. */
export interface Account {
    readonly id: number;
    readonly username: unknown;
    /** The hash. */
    readonly password: unknown;
    readonly twofa_status: unknown;
    readonly twofa_secret: unknown;
}

const accounts = storedTable("user", ["username", "password", "twofa_status", "twofa_secret"]);

/** The accounts. It does not check passwords or codes: the caller does that before a change. */
export class AccountRepository extends Context.Service<
    AccountRepository,
    {
        /** The oldest account, also if it is disabled. None if its ID cannot be read, never the next account. */
        readonly first: Effect.Effect<Account | undefined, SqliteError>;
        /** Whether there is no account yet. */
        readonly none: Effect.Effect<boolean, SqliteError>;
        /** An account, also if it is disabled. */
        find(id: number): Effect.Effect<Account | undefined, SqliteError>;
        findActive(id: number | null): Effect.Effect<Account | undefined, SqliteError>;
        /** Finds an active account by its exact name, as a token has it. */
        findActiveByName(username: unknown): Effect.Effect<Account | undefined, SqliteError>;
        /** Finds an active account by a name that someone typed: spaces around it do not count. */
        findActiveByTypedName(username: string): Effect.Effect<Account | undefined, SqliteError>;
        /** Adds an account if there is none, and reports whether it did. */
        addFirst(username: string, hash: string): Effect.Effect<boolean, SqliteError>;
        /** Replaces the hash only while `currentHash` is still stored, and reports whether it did. */
        replacePassword(id: number, currentHash: unknown, newHash: string): Effect.Effect<boolean, SqliteError>;
        /** Replaces the hash whatever is stored. */
        resetPassword(id: number, hash: string): Effect.Effect<void, SqliteError>;
        /** Stores a secret that is not in use yet. It reports false if 2FA is already on. */
        prepareTwoFactor(id: number | null, secret: string): Effect.Effect<boolean, SqliteError>;
        /** Turns 2FA on if `secret` is still the prepared one, and reports whether it did. */
        enableTwoFactor(id: number | null, secret: string | null): Effect.Effect<boolean, SqliteError>;
        /** Marks a code as used. It reports false if it was the last one used. */
        consumeToken(id: number, token: string): Effect.Effect<boolean, SqliteError>;
        disableTwoFactor(id: number | null): Effect.Effect<void, SqliteError>;
    }
>()("iglo.monitor/repositories/AccountRepository") {
    static readonly layer = Layer.effect(
        AccountRepository,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;

            const findFirst = (condition?: string, params?: Array<unknown>) =>
                accounts.findFirst(sqlite, condition, params);

            return AccountRepository.of({
                first: findFirst().pipe(Effect.withSpan("AccountRepository.first")),
                none: Effect.map(
                    sqlite.getAll(FoundRow, "SELECT 1 AS found FROM user LIMIT 1"),
                    (rows) => rows.length === 0
                ).pipe(Effect.withSpan("AccountRepository.none")),
                find: Effect.fn("AccountRepository.find")((id: number) => findFirst("id = ?", [id])),
                findActive: Effect.fn("AccountRepository.findActive")((id: number | null) =>
                    findFirst("id = ? AND active = 1", [id])
                ),
                findActiveByName: Effect.fn("AccountRepository.findActiveByName")((username: unknown) =>
                    findFirst("username = ? AND active = 1", [username])
                ),
                findActiveByTypedName: Effect.fn("AccountRepository.findActiveByTypedName")((username: string) =>
                    findFirst("TRIM(username) = ? AND active = 1", [username.trim()])
                ),
                addFirst: Effect.fn("AccountRepository.addFirst")((username: string, hash: string) =>
                    findsRow(
                        sqlite,
                        `INSERT INTO user (username, password)
                         SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM user)
                         RETURNING 1 AS found`,
                        [username, hash]
                    )
                ),
                replacePassword: Effect.fn("AccountRepository.replacePassword")(
                    (id: number, currentHash: unknown, newHash: string) =>
                        findsRow(
                            sqlite,
                            "UPDATE user SET password = ? WHERE id = ? AND password = ? RETURNING 1 AS found",
                            [newHash, id, currentHash]
                        )
                ),
                resetPassword: Effect.fn("AccountRepository.resetPassword")((id: number, hash: string) =>
                    sqlite.exec("UPDATE user SET password = ? WHERE id = ?", [hash, id])
                ),
                prepareTwoFactor: Effect.fn("AccountRepository.prepareTwoFactor")((id: number | null, secret: string) =>
                    findsRow(
                        sqlite,
                        `UPDATE user SET twofa_secret = ?, twofa_last_token = NULL
                         WHERE id = ? AND twofa_status = 0
                         RETURNING 1 AS found`,
                        [secret, id]
                    )
                ),
                enableTwoFactor: Effect.fn("AccountRepository.enableTwoFactor")(
                    (id: number | null, secret: string | null) =>
                        findsRow(
                            sqlite,
                            `UPDATE user SET twofa_status = 1
                         WHERE id = ? AND twofa_status = 0 AND twofa_secret = ?
                         RETURNING 1 AS found`,
                            [id, secret]
                        )
                ),
                consumeToken: Effect.fn("AccountRepository.consumeToken")((id: number, token: string) =>
                    findsRow(
                        sqlite,
                        `UPDATE user SET twofa_last_token = ?
                         WHERE id = ? AND (twofa_last_token IS NULL OR twofa_last_token != ?)
                         RETURNING 1 AS found`,
                        [token, id, token]
                    )
                ),
                disableTwoFactor: Effect.fn("AccountRepository.disableTwoFactor")((id: number | null) =>
                    sqlite.exec(
                        "UPDATE user SET twofa_status = 0, twofa_secret = NULL, twofa_last_token = NULL WHERE id = ?",
                        [id]
                    )
                ),
            });
        })
    );
}
