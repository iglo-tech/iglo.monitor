"use strict";

import fs from "fs";
import { SQLiteModel } from "@/server/sqlite-model";
import type { StoredModel } from "@/server/sqlite-model";
import { Database as BunDatabase, SQLiteError } from "bun:sqlite";
import type { SQLQueryBindings } from "bun:sqlite";
import dayjs from "dayjs";
import { findUnknownColumn, isAllowedStoreColumn } from "@/db/schema/column-metadata";
import { expectedTableColumns } from "@/db/schema/expected-schema";
import { hydrateModelFromRow, normalizeRowForStore } from "@/server/sqlite-model-hydration";
import type { ModelConstructor, ModelRow } from "@/server/sqlite-model-hydration";

type SQLiteModelMapping = Readonly<Record<string, ModelConstructor>>;
type SQLiteDatabase = Pick<BunDatabase, "query" | "run" | "close" | "inTransaction">;
type DatabaseFactory = (sqlitePath: string, options: { create: boolean; strict: boolean }) => SQLiteDatabase;

/** What code outside the store needs from it. */
export type SQLiteStoreContract = Pick<
    SQLiteStore,
    | "exec"
    | "getAll"
    | "getRow"
    | "getCell"
    | "find"
    | "findOne"
    | "hasTable"
    | "begin"
    | "transact"
    | "connect"
    | "close"
    | "isOpen"
>;

export type SQLiteTransaction = Pick<SQLiteStoreContract, "exec" | "getAll" | "getRow" | "getCell" | "hasTable"> & {
    commit(): Promise<void>;
    rollback(): Promise<void>;
};

export type StoreTransaction = SQLiteTransaction & Pick<SQLiteStore, "createModel" | "saveModel" | "deleteModel">;

/** The statements of `transact`. They run at once, on the connection that holds the transaction. */
export interface SynchronousTransaction {
    exec(sql: string, params?: Array<unknown>): void;
    /** A table that does not exist has no rows. */
    getAll(sql: string, params?: Array<unknown>): Array<ModelRow>;
    /** Like `getAll`, but fails if a table does not exist. */
    query(sql: string, params?: Array<unknown>): Array<ModelRow>;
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

type QueueItem =
    | { type: "transaction"; resolve: (transaction: StoreTransaction) => void; reject: (error: unknown) => void }
    | {
          type: "operation";
          operation: () => unknown;
          resolve: (value: unknown) => void;
          reject: (error: unknown) => void;
      };

function normalizeSql(sql: string) {
    return sql.replace(/`/g, '"');
}

function conditionSql(condition: string) {
    const trimmed = condition.trim();
    if (!trimmed) {
        return "";
    }
    if (/^(where|order by|group by|limit)\b/i.test(trimmed)) {
        return condition;
    }
    return ` WHERE ${condition}`;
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
    #modelMapping: SQLiteModelMapping;
    #modelTables = new WeakMap<SQLiteModel, string>();
    #poisonError: Error | null = null;
    sqlitePath: string | null = null;
    dbConfig = { type: "sqlite" };
    #transactionOwner: symbol | null = null;
    #transactionQueue: Array<QueueItem> = [];
    #processingQueue = false;
    #transacting = false;

    constructor({
        modelMapping,
        databaseFactory = (sqlitePath, options) => new BunDatabase(sqlitePath, options),
    }: {
        modelMapping: SQLiteModelMapping;
        databaseFactory?: DatabaseFactory;
    }) {
        if (!modelMapping || typeof modelMapping !== "object") {
            throw new TypeError("SQLiteStore requires an explicit model mapping");
        }
        this.#databaseFactory = databaseFactory;
        this.#modelMapping = Object.freeze({ ...modelMapping });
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
        this.sqlitePath = sqlitePath;
        this.dbConfig = { type: "sqlite" };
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
        try {
            return await this.#runDatabaseOperation(null, () => {
                const db = this.#db;
                this.#db = null;
                db?.close();
            });
        } catch (error) {
            if (error !== this.#poisonError) {
                throw error;
            }
        }
    }

    #modelForTable(table: string, row: ModelRow = {}) {
        const Model = this.#modelMapping[table] || SQLiteModel;
        const model = hydrateModelFromRow(Model, table, row);
        this.#modelTables.set(model, table);
        return model;
    }

    createModel(table: string) {
        return this.#modelForTable(table);
    }

    hydrateModel(table: string, row: ModelRow = {}) {
        return this.#modelForTable(table, row);
    }

    hydrateModels(table: string, rows: Array<ModelRow> = []) {
        return rows.map((row) => this.#modelForTable(table, row));
    }

    #tableForModel(model: SQLiteModel, operation: string) {
        const table = this.#modelTables.get(model);
        if (!table) {
            throw new Error(`Cannot ${operation} model that is not owned by this SQLite store`);
        }
        return table;
    }

    /** Leaves out the columns that somebody else added to the table, so that a save keeps their values. */
    #withoutExtraColumns(table: string, row: ModelRow): ModelRow {
        if (!Object.hasOwn(expectedTableColumns, table)) {
            return row;
        }
        const unknown = Object.keys(row).filter((column) => !isAllowedStoreColumn(table, column));
        if (unknown.length === 0) {
            return row;
        }
        // Unlike `table_info`, this lists generated columns too.
        const existing = new Set(this.#getAll(`PRAGMA table_xinfo("${table}")`).map(({ name }) => name));
        const extra = new Set(unknown.filter((column) => existing.has(column)));
        return Object.fromEntries(Object.entries(row).filter(([column]) => !extra.has(column)));
    }

    #saveModel(model: SQLiteModel) {
        const table = this.#tableForModel(model, "save");

        let row: ModelRow = {};
        for (const [key, value] of Object.entries(model)) {
            if (key === "id" || key.startsWith("_") || typeof value === "function") {
                continue;
            }
            row[key] = value;
        }
        row = normalizeRowForStore(table, row);
        row = this.#withoutExtraColumns(table, row);

        const columns = Object.keys(row);
        const unknown = findUnknownColumn(table, columns);
        if (unknown !== undefined) {
            throw new Error(`Refusing to store unknown column ${table}.${unknown}`);
        }
        if (model.id) {
            if (columns.length > 0) {
                const assignments = columns.map((column) => `"${column}" = ?`).join(", ");
                this.#exec(`UPDATE "${table}" SET ${assignments} WHERE id = ?`, [
                    ...columns.map((column) => row[column]),
                    model.id,
                ]);
            }
            return model.id;
        }

        if (columns.length === 0) {
            const result = this.#database().query(`INSERT INTO "${table}" DEFAULT VALUES`).run();
            model.id = Number(result.lastInsertRowid);
            return model.id;
        }

        const placeholders = columns.map(() => "?").join(", ");
        const result = this.#database()
            .query(
                `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${placeholders})`
            )
            .run(...columns.map((column) => row[column] as SQLQueryBindings));
        model.id = Number(result.lastInsertRowid);
        return model.id;
    }

    async saveModel(model: SQLiteModel) {
        return this.#runDatabaseOperation(null, () => this.#saveModel(model));
    }

    #deleteModel(model: SQLiteModel) {
        const table = this.#tableForModel(model, "delete");
        if (model.id) {
            this.#exec(`DELETE FROM "${table}" WHERE id = ?`, [model.id]);
            model.id = 0;
        }
    }

    async deleteModel(model: SQLiteModel) {
        return this.#runDatabaseOperation(null, () => this.#deleteModel(model));
    }

    #exec(sql: string, params: Array<unknown> = []) {
        this.#database()
            .query(normalizeSql(sql))
            .run(...(params as Array<SQLQueryBindings>));
    }

    #query(sql: string, params: Array<unknown> = []) {
        return this.#database()
            .query<ModelRow, Array<SQLQueryBindings>>(normalizeSql(sql))
            .all(...(params as Array<SQLQueryBindings>));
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
                    .query<ModelRow, Array<SQLQueryBindings>>(normalizeSql(sql))
                    .get(...(params as Array<SQLQueryBindings>)) || null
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

    #getCol(sql: string, params: Array<unknown> = []) {
        const rows = this.#getAll(sql, params);
        return rows.map((row) => row[Object.keys(row)[0]]);
    }

    #getAssoc(sql: string, params: Array<unknown> = []) {
        const rows = this.#getAll(sql, params);
        const result: ModelRow = {};
        for (const row of rows) {
            const keys = Object.keys(row);
            result[String(row[keys[0]])] = row[keys[1]];
        }
        return result;
    }

    #find(table: string, condition = "", params: Array<unknown> = []) {
        const rows = this.#getAll(`SELECT * FROM "${table}" ${conditionSql(condition)}`, params);
        return rows.map((row) => this.#modelForTable(table, row) as StoredModel);
    }

    #findOne(table: string, condition = "", params: Array<unknown> = []) {
        const row = this.#getRow(`SELECT * FROM "${table}" ${conditionSql(condition)} LIMIT 1`, params);
        return row ? (this.#modelForTable(table, row) as StoredModel) : null;
    }

    async exec(sql: string, params: Array<unknown> = []) {
        return this.#runDatabaseOperation(null, () => this.#exec(sql, params));
    }

    async getAll(sql: string, params: Array<unknown> = []) {
        return this.#runDatabaseOperation(null, () => this.#getAll(sql, params));
    }

    async getRow(sql: string, params: Array<unknown> = []) {
        return this.#runDatabaseOperation(null, () => this.#getRow(sql, params));
    }

    async getCell(sql: string, params: Array<unknown> = []) {
        return this.#runDatabaseOperation(null, () => this.#getCell(sql, params));
    }

    async getCol(sql: string, params: Array<unknown> = []) {
        return this.#runDatabaseOperation(null, () => this.#getCol(sql, params));
    }

    async getAssoc(sql: string, params: Array<unknown> = []) {
        return this.#runDatabaseOperation(null, () => this.#getAssoc(sql, params));
    }

    async find(table: string, condition = "", params: Array<unknown> = []) {
        return this.#runDatabaseOperation(null, () => this.#find(table, condition, params));
    }

    async findAll(table: string, condition = "", params: Array<unknown> = []) {
        return this.#runDatabaseOperation(null, () => this.#find(table, condition, params));
    }

    async findOne(table: string, condition = "", params: Array<unknown> = []) {
        return this.#runDatabaseOperation(null, () => this.#findOne(table, condition, params));
    }

    async load(table: string, id: unknown) {
        return this.#runDatabaseOperation(null, () => this.#findOne(table, " id = ? ", [id]));
    }

    async count(table: string, condition = "", params: Array<unknown> = []) {
        return this.#runDatabaseOperation(null, () =>
            Number(this.#getCell(`SELECT COUNT(*) FROM "${table}"${conditionSql(condition)}`, params))
        );
    }

    async hasTable(table: string) {
        return this.#runDatabaseOperation(
            null,
            () => !!this.#getCell("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table])
        );
    }

    #assertUsable() {
        if (this.#poisonError) {
            throw this.#poisonError;
        }
        // The body of `transact` never gives up the thread, so this call comes from that body.
        if (this.#transacting) {
            throw new Error("Code inside a transaction called the SQLite store directly instead of the transaction");
        }
    }

    #runDatabaseOperation<Result>(owner: symbol | null, operation: () => Result): Result | Promise<Result> {
        this.#assertUsable();
        if (owner !== null) {
            if (owner !== this.#transactionOwner) {
                throw new Error("Transaction has finished");
            }
            return operation();
        }

        if (!this.#transactionOwner && !this.#processingQueue && this.#transactionQueue.length === 0) {
            return operation();
        }

        return new Promise<Result>((resolve, reject) => {
            this.#transactionQueue.push({
                type: "operation",
                operation,
                resolve: resolve as (value: unknown) => void,
                reject,
            });
            this.#drainTransactionQueue();
        });
    }

    /**
     * Takes the write lock at once, unless the transaction only reads. One that reads first gets no wait for another
     * program's lock when it writes: SQLite then ignores `busy_timeout` and fails the write.
     */
    #begin(mode: TransactionMode = "write") {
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

    #drainTransactionQueue() {
        if (this.#poisonError) {
            this.#rejectTransactionQueue(this.#poisonError);
            return;
        }
        if (this.#transactionOwner || this.#processingQueue) {
            return;
        }

        const item = this.#transactionQueue.shift();
        if (!item) {
            return;
        }

        if (item.type === "transaction") {
            const owner = Symbol("sqlite-transaction");
            this.#transactionOwner = owner;
            try {
                this.#begin();
                item.resolve(this.#createTransaction(owner));
            } catch (error) {
                this.#transactionOwner = null;
                item.reject(error);
                this.#drainTransactionQueue();
            }
            return;
        }

        this.#processingQueue = true;
        Promise.resolve()
            .then(item.operation)
            .then(item.resolve, item.reject)
            .finally(() => {
                this.#processingQueue = false;
                this.#drainTransactionQueue();
            });
    }

    #rejectTransactionQueue(error: unknown) {
        for (const item of this.#transactionQueue.splice(0)) {
            item.reject(error);
        }
    }

    #quarantine(error: unknown) {
        const db = this.#db;
        this.#db = null;
        this.#transactionOwner = null;
        let cause = error;
        try {
            db?.close();
        } catch (closeError) {
            cause = new AggregateError([error, closeError], "SQLite transaction and connection close failed");
        }
        this.#poisonError = new Error("SQLite store is quarantined after transaction rollback failure", { cause });
        this.#rejectTransactionQueue(this.#poisonError);
    }

    #createTransaction(owner: symbol): StoreTransaction {
        let finished = false;
        const run = <Result>(operation: () => Result) => {
            if (finished) {
                throw new Error("Transaction has finished");
            }
            return this.#runDatabaseOperation(owner, () => {
                assertInTransaction(this.#database());
                return operation();
            });
        };
        const release = () => {
            this.#transactionOwner = null;
            this.#drainTransactionQueue();
        };
        const rollback = (db: SQLiteDatabase, commitFailure: { cause: unknown } | null) => {
            if (!db.inTransaction) {
                return;
            }
            try {
                db.run("ROLLBACK");
            } catch (rollbackError) {
                const error = commitFailure
                    ? new AggregateError([commitFailure.cause, rollbackError], "SQLite COMMIT and ROLLBACK failed")
                    : rollbackError;
                this.#quarantine(error);
                throw error;
            }
        };
        const finish = async (command: "COMMIT" | "ROLLBACK") => {
            if (finished) {
                return;
            }
            if (owner !== this.#transactionOwner) {
                throw new Error("Transaction has finished");
            }
            const db = this.#database();
            finished = true;
            if (command === "ROLLBACK") {
                rollback(db, null);
                release();
                return;
            }
            try {
                assertInTransaction(db);
                db.run("COMMIT");
            } catch (error) {
                rollback(db, { cause: error });
                release();
                throw error;
            }
            release();
        };
        return {
            exec: async (sql: string, params: Array<unknown> = []) => run(() => this.#exec(sql, params)),
            getAll: async (sql: string, params: Array<unknown> = []) => run(() => this.#getAll(sql, params)),
            getRow: async (sql: string, params: Array<unknown> = []) => run(() => this.#getRow(sql, params)),
            getCell: async (sql: string, params: Array<unknown> = []) => run(() => this.#getCell(sql, params)),
            hasTable: async (table) =>
                run(() => !!this.#getCell("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table])),
            createModel: (table) => this.createModel(table),
            saveModel: async (model) => run(() => this.#saveModel(model)),
            deleteModel: async (model) => run(() => this.#deleteModel(model)),
            commit: () => finish("COMMIT"),
            rollback: () => finish("ROLLBACK"),
        };
    }

    /**
     * Runs a synchronous body between BEGIN IMMEDIATE and COMMIT, after the work that is already queued. Nothing else
     * runs in between, so the body cannot wait for the queue, and `signal` can cancel it only before it starts.
     *
     * A body that only reads can use `"read"`. It then sees one state of the database, and does not wait for a write of
     * another program.
     */
    async transact<Result>(
        body: TransactionBody<Result>,
        signal?: AbortSignal,
        mode: TransactionMode = "write"
    ): Promise<Result> {
        return this.#runDatabaseOperation(null, () => {
            signal?.throwIfAborted();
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
        });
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

    async begin() {
        this.#assertUsable();
        this.#database();
        return new Promise<StoreTransaction>((resolve, reject) => {
            this.#transactionQueue.push({ type: "transaction", resolve, reject });
            this.#drainTransactionQueue();
        });
    }

    isoDateTime(value: dayjs.ConfigType = dayjs.utc()) {
        return dayjs(value).utc().format("YYYY-MM-DD HH:mm:ss");
    }

    isoDateTimeMillis(value: dayjs.ConfigType = dayjs.utc()) {
        return dayjs(value).utc().format("YYYY-MM-DD HH:mm:ss.SSS");
    }
}

export { SQLiteStore };
