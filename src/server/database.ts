// @ts-nocheck

import fs from "fs";
import type { SQLiteStoreContract } from "@/server/db-migrations";
import type { DataPaths } from "@/server/services/data-directory";

type DatabasePaths = Pick<DataPaths, "dataDir" | "sqlitePath">;

const fsAsync = fs.promises;
import { log } from "@/server/logger";
import { runCommandSync } from "@/server/process-helper";
import path from "path";
import { isCompiledBinary } from "@/server/app-paths";
import { getEmbeddedDatabaseTemplatePath } from "@/server/database-template";

// Source runs only; the executable embeds its template.
const checkoutRoot = path.join(import.meta.dirname, "../..");

class Database {
    /**
     * Bootstrap database for SQLite
     * @type {string}
     */
    static readonly templatePath = path.join(checkoutRoot, "out/kuma.db");

    // A source run regenerates the ignored template for every new database, so it is never missing or
    // older than the schema. Run by package script name: Bun bundles a script whose path appears here.
    static generateSourceTemplate(sqlitePath: string) {
        if (isCompiledBinary() || fs.existsSync(sqlitePath)) {
            return;
        }
        const result = runCommandSync(process.execPath, ["run", "build:kuma-db"], { cwd: checkoutRoot });
        if (result.code !== 0) {
            throw new Error(`Failed to generate the database template: ${result.stderr}`);
        }
    }

    static getTemplatePath() {
        return isCompiledBinary() ? getEmbeddedDatabaseTemplatePath() : Database.templatePath;
    }

    /**
     * Remove legacy db-config.json left over from multi-backend installs.
     * iglo.monitor is SQLite-only; the file is no longer read or written.
     * @param {string} dataDir The data directory
     * @returns {void}
     */
    static removeLegacyDbConfig(dataDir: string) {
        const legacyPath = path.join(dataDir, "db-config.json");
        if (fs.existsSync(legacyPath)) {
            fs.unlinkSync(legacyPath);
            log.info("db", "Removed legacy db-config.json (SQLite-only, config file no longer used)");
        }
    }

    /**
     * Connect to the database
     * @param {SQLiteStoreContract} store The store to open
     * @param {DatabasePaths} paths Where the database is
     * @param {boolean} testMode Should the connection be started in test mode?
     * @param {boolean} noLog Should logs not be output?
     * @returns {Promise<void>}
     */
    static async connect(
        store: SQLiteStoreContract,
        { dataDir, sqlitePath }: DatabasePaths,
        testMode = false,
        noLog = false
    ) {
        Database.removeLegacyDbConfig(dataDir);
        log.info("db", "Database Type: sqlite (bun:sqlite)");
        Database.generateSourceTemplate(sqlitePath);
        await store.connect({
            sqlitePath,
            templatePath: Database.getTemplatePath(),
            testMode,
        });
        if (!noLog) {
            log.debug("db", "SQLite config:");
            log.debug("db", await store.getAll("PRAGMA journal_mode"));
            log.debug("db", await store.getAll("PRAGMA cache_size"));
            log.debug("db", "SQLite Version: " + (await store.getCell("SELECT sqlite_version()")));
        }
    }

    /**
     * @returns {Promise<void>}
     */
    static async close(store: SQLiteStoreContract) {
        log.info("db", "Closing the database");

        // Flush WAL to main database
        await store.exec("PRAGMA wal_checkpoint(TRUNCATE)");

        await store.close();
        log.info("db", "Database closed");
    }

    /**
     * Get the size of the database (SQLite only)
     * @param {string} sqlitePath The database file
     * @returns {Promise<number>} Size of database
     */
    static async getSize(sqlitePath: string) {
        log.debug("db", "Database.getSize()");
        let stats = await fsAsync.stat(sqlitePath);
        log.debug("db", stats);
        return stats.size;
    }

    /**
     * Shrink the database
     * @returns {Promise<void>}
     */
    static async shrink(store: SQLiteStoreContract) {
        await store.exec("VACUUM");
    }
}

export default Database;
