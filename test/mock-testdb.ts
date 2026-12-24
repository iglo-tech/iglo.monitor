import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sync as rimrafSync } from "rimraf";
import * as Effect from "effect/Effect";
import { DatabaseTemplate } from "@/server/services/database-template";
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
        const templatePath = await Effect.runPromise(
            DatabaseTemplate.use(({ prepare }) => prepare).pipe(Effect.provide(DatabaseTemplate.layer))
        );
        await this.store.connect({ sqlitePath: path.join(this.dataDir, "kuma.db"), templatePath, testMode: true });
    }

    async destroy() {
        await this.store.close();
        this.dataDir && rimrafSync(this.dataDir);
    }
}

export default TestDB;
