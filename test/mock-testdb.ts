import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sync as rimrafSync } from "rimraf";
import Database from "@/server/database";
import { dataPathsIn } from "@/server/services/data-directory";
import { SQLiteStore } from "@/server/sqlite-store";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";

class TestDB {
    dataDir: string;
    readonly store: SQLiteStore;

    // A fresh directory under os.tmpdir() per instance: parallel test workers
    // never share a database, and scripts/verify points TMPDIR at a tmpfs.
    constructor(dir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-testdb-"))) {
        this.dataDir = dir;
        this.store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    }

    async create() {
        await Database.connect(this.store, dataPathsIn(this.dataDir), true);
    }

    async destroy() {
        await Database.close(this.store);
        this.dataDir && rimrafSync(this.dataDir);
    }
}

export default TestDB;
