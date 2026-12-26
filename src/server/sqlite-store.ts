import fs from "node:fs";
import { Database as BunDatabase, SQLiteError } from "bun:sqlite";

// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Only a schema of its reader says what is in a row.
export type StoredRow = Record<string, unknown>;

interface Statement {
    // Bun checks the values itself: it throws on a Date, but stores undefined and NaN as null.
    run(...params: Array<unknown>): void;
    all(...params: Array<unknown>): Array<StoredRow>;
    get(...params: Array<unknown>): StoredRow | null;
}
type SQLiteDatabase = Pick<BunDatabase, "run" | "close" | "inTransaction"> & { query(sql: string): Statement };
type DatabaseFactory = (sqlitePath: string, options: { create: boolean; strict: boolean }) => SQLiteDatabase;

/** What code outside the store needs from it. */
export type SQLiteStoreContract = Pick<
    SQLiteStore,
    "exec" | "getAll" | "getRow" | "getCell" | "hasTable" | "transact" | "connect" | "close" | "isOpen"
>;

/** The statements of `transact`. They run at once, on the connection that holds the transaction. */
export interface SynchronousTransaction {
    exec(sql: string, params?: Array<unknown>): void;
    /** A table that does not exist has no rows. */
    getAll(sql: string, params?: Array<unknown>): Array<StoredRow>;
    /** Like `getAll`, but fails if a table does not exist. */
    query(sql: string, params?: Array<unknown>): Array<StoredRow>;
    /** Runs the body in a savepoint, so that its writes can be undone without ending the transaction. */
    nested<Result>(body: TransactionBody<Result>): Result;
}

interface TransactionOutcome<Result> {
    /** Writes stay only when this is true. */
    commit: boolean;
    result: Result;
    /** Runs right after COMMIT, before any other code. It must not throw. A nested transaction ignores it. */
    afterCommit?: () => void;
}

/** `"read"` takes no write lock, so its body must not write. */
export type TransactionMode = "read" | "write";
export type TransactionBody<Result> = (transaction: SynchronousTransaction) => TransactionOutcome<Result>;

function normalizeSql(sql: string) {
    return sql.replaceAll("`", '"');
}

function isMissingTableError(error: unknown) {
    return error instanceof Error && error.message.includes("no such table");
}

// Comments and semicolons may come before the keyword.
const TRANSACTION_CONTROL =
    /^(?:[\s;]|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

/**
 * SQLite itself can end a transaction, for example when the disk is full. Later statements would then be stored one by
 * one. Not every such end reaches the caller as an error, so the connection is asked.
 */
function assertInTransaction(db: SQLiteDatabase) {
    if (!db.inTransaction) {
        throw new Error("SQLite has already ended this transaction");
    }
}

class SQLiteStore {
    #db: SQLiteDatabase | null = null;
    #databaseFactory: DatabaseFactory;
    #poisonError: Error | null = null;
    sqlitePath: string | null = null;
    #transacting = false;

    constructor({
        databaseFactory = (sqlitePath, options) => new BunDatabase(sqlitePath, options),
    }: { databaseFactory?: DatabaseFactory } = {}) {
        this.#databaseFactory = databaseFactory;
    }

    isOpen() {
        return this.#db !== null;
    }

    #database() {
        if (this.#poisonError) {
            throw this.#poisonError;
        }
        if (!this.#db) {
            throw new Error("SQLite database is closed");
        }
        return this.#db;
    }

    /** Connects without an upgrade. A database that does not exist becomes a copy of the template. */
    async connect({
        sqlitePath,
        templatePath,
        testMode = false,
    }: {
        sqlitePath: string;
        templatePath: string | null;
        testMode?: boolean;
    }) {
        if (this.#poisonError) {
            throw this.#poisonError;
        }
        this.#assertOutsideTransaction();
        this.sqlitePath = sqlitePath;
        if (templatePath !== null && !fs.existsSync(sqlitePath)) {
            // Bun compiled binaries expose embedded files under `/$bunfs/...`.
            // `fs.copyFileSync` fails there with ENOENT; read+write works.
            fs.writeFileSync(sqlitePath, fs.readFileSync(templatePath));
        }

        this.#db = this.#databaseFactory(sqlitePath, { create: true, strict: true });
        const db = this.#database();
        db.run(testMode ? "PRAGMA journal_mode = MEMORY" : "PRAGMA journal_mode = WAL");
        db.run("PRAGMA foreign_keys = ON");
        db.run("PRAGMA cache_size = -12000");
        db.run("PRAGMA auto_vacuum = INCREMENTAL");
        db.run("PRAGMA busy_timeout = 5000");
        db.run("PRAGMA synchronous = NORMAL");
    }

    async close() {
        if (!this.#db) {
            return;
        }
        this.#assertOutsideTransaction();
        const db = this.#db;
        this.#db = null;
        db.close();
    }

    #exec(sql: string, params: Array<unknown> = []) {
        this.#database()
            .query(normalizeSql(sql))
            .run(...params);
    }

    #query(sql: string, params: Array<unknown> = []) {
        return this.#database()
            .query(normalizeSql(sql))
            .all(...params);
    }

    #getAll(sql: string, params: Array<unknown> = []) {
        try {
            return this.#query(sql, params);
        } catch (error) {
            if (isMissingTableError(error)) {
                return [];
            }
            throw error;
        }
    }

    #getRow(sql: string, params: Array<unknown> = []) {
        try {
            return (
                this.#database()
                    .query(normalizeSql(sql))
                    .get(...params) || null
            );
        } catch (error) {
            if (isMissingTableError(error)) {
                return null;
            }
            throw error;
        }
    }

    #getCell(sql: string, params: Array<unknown> = []) {
        const row = this.#getRow(sql, params);
        if (!row) {
            return null;
        }
        return row[Object.keys(row)[0]];
    }

    async exec(sql: string, params: Array<unknown> = []) {
        this.#assertOutsideTransaction();
        this.#exec(sql, params);
    }

    async getAll(sql: string, params: Array<unknown> = []) {
        this.#assertOutsideTransaction();
        return this.#getAll(sql, params);
    }

    async getRow(sql: string, params: Array<unknown> = []) {
        this.#assertOutsideTransaction();
        return this.#getRow(sql, params);
    }

    async getCell(sql: string, params: Array<unknown> = []) {
        this.#assertOutsideTransaction();
        return this.#getCell(sql, params);
    }

    async getCol(sql: string, params: Array<unknown> = []) {
        this.#assertOutsideTransaction();
        return this.#getAll(sql, params).map((row) => row[Object.keys(row)[0]]);
    }

    async hasTable(table: string) {
        this.#assertOutsideTransaction();
        return !!this.#getCell("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table]);
    }

    #assertOutsideTransaction() {
        // The body of `transact` never gives up the thread, so this call comes from that body.
        if (this.#transacting) {
            throw new Error("Code inside a transaction called the SQLite store directly instead of the transaction");
        }
    }

    /**
     * Takes the write lock at once, unless the transaction only reads. One that reads first gets no wait for another
     * program's lock when it writes: SQLite then ignores `busy_timeout` and fails the write.
     */
    #begin(mode: TransactionMode) {
        const db = this.#database();
        try {
            db.run(mode === "write" ? "BEGIN IMMEDIATE" : "BEGIN DEFERRED");
        } catch (error) {
            if (error instanceof SQLiteError && error.code?.startsWith("SQLITE_BUSY")) {
                throw new Error("Another program is using the database. Try again.", { cause: error });
            }
            throw error;
        }
        return db;
    }

    #quarantine(error: unknown) {
        const db = this.#db;
        this.#db = null;
        let cause = error;
        try {
            db?.close();
        } catch (closeError) {
            cause = new AggregateError([error, closeError], "SQLite transaction and connection close failed");
        }
        this.#poisonError = new Error("SQLite store is quarantined after transaction rollback failure", { cause });
    }

    /**
     * Runs a synchronous body between BEGIN IMMEDIATE and COMMIT. The body never gives up the thread, so nothing else
     * runs in between.
     *
     * A body that only reads can use `"read"`. It then sees one state of the database, and does not wait for a write of
     * another program.
     */
    async transact<Result>(body: TransactionBody<Result>, mode: TransactionMode = "write"): Promise<Result> {
        this.#assertOutsideTransaction();
        const db = this.#begin(mode);
        this.#transacting = true;
        let outcome: TransactionOutcome<Result>;
        try {
            outcome = this.#runTransaction(db, body);
        } finally {
            this.#transacting = false;
        }
        if (outcome.commit) {
            outcome.afterCommit?.();
        }
        return outcome.result;
    }

    #runTransaction<Result>(db: SQLiteDatabase, body: TransactionBody<Result>): TransactionOutcome<Result> {
        let broken: { cause: unknown } | null = null;
        // The number of the innermost transaction that is running. Only its own handle may be used: a write through an
        // outer one would vanish with the savepoint, and one through a finished one would escape its rollback.
        let active = 0;
        let started = 0;
        const run = <Value>(operation: () => Value, required = false) => {
            if (broken) {
                throw broken.cause;
            }
            assertInTransaction(db);
            try {
                return operation();
            } catch (error) {
                if (required || !db.inTransaction) {
                    broken = { cause: error };
                }
                throw error;
            }
        };
        const control = (sql: string) => run(() => db.run(sql), true);
        const createHandle = (id: number): SynchronousTransaction => {
            const assertActive = () => {
                if (id !== active) {
                    throw new Error("Transaction has finished, or another transaction inside it is running");
                }
            };
            const statement = <Value>(sql: string, operation: () => Value) => {
                assertActive();
                if (TRANSACTION_CONTROL.test(sql)) {
                    throw new Error("A statement inside a transaction cannot begin or end one");
                }
                return run(operation);
            };
            return {
                exec: (sql, params) => statement(sql, () => this.#exec(sql, params)),
                getAll: (sql, params) => statement(sql, () => this.#getAll(sql, params)),
                query: (sql, params) => statement(sql, () => this.#query(sql, params)),
                nested: (nestedBody) => {
                    assertActive();
                    const nestedID = ++started;
                    const savepoint = `nested_${nestedID}`;
                    control(`SAVEPOINT ${savepoint}`);
                    active = nestedID;
                    let commit = false;
                    try {
                        const outcome = nestedBody(createHandle(nestedID));
                        commit = outcome.commit;
                        return outcome.result;
                    } finally {
                        active = id;
                        // Without a transaction there is no savepoint to undo, and an error here would hide the first.
                        if (!broken && db.inTransaction) {
                            if (!commit) {
                                control(`ROLLBACK TO ${savepoint}`);
                            }
                            control(`RELEASE ${savepoint}`);
                        }
                    }
                },
            };
        };

        try {
            const outcome = body(createHandle(0));
            if (outcome.commit) {
                control("COMMIT");
            }
            return outcome;
        } finally {
            active = -1;
            if (db.inTransaction) {
                this.#rollbackOrQuarantine(db);
            }
        }
    }

    #rollbackOrQuarantine(db: SQLiteDatabase) {
        try {
            db.run("ROLLBACK");
        } catch (error) {
            this.#quarantine(error);
        }
    }
}

export { SQLiteStore };
