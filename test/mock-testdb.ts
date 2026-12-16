import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sync as rimrafSync } from "rimraf";
import Database from "@/server/database";
import { BunSQLiteRedbean } from "@/server/sqlite-core";
import "@/server/model-registry";

class TestDB {
    dataDir: string;
    readonly store: BunSQLiteRedbean;

    // A fresh directory under os.tmpdir() per instance: parallel test workers
    // never share a database, and scripts/verify points TMPDIR at a tmpfs.
    constructor(dir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-testdb-"))) {
        this.dataDir = dir;
        this.store = new BunSQLiteRedbean();
    }

    async create() {
        Database.initDataDir({ "data-dir": this.dataDir });
        await Database.connect(this.store, true);
    }

    async destroy() {
        await Database.close(this.store);
        this.dataDir && rimrafSync(this.dataDir);
    }
}

export default TestDB;
