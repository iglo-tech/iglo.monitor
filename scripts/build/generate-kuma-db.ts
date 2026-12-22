#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { Database as BunDatabase } from "bun:sqlite";
import { applySqlFile } from "@/db/schema/sql-utils";
import { LATEST_SCHEMA_VERSION, SCHEMA_VERSION_KEY } from "@/server/db-migrations";

const projectRoot = path.resolve(import.meta.dirname, "../..");
const schemaPath = path.join(projectRoot, "src/db/schema/current.sql");
const outputPath = path.join(projectRoot, "out/kuma.db");

function main() {
    const sql = fs.readFileSync(schemaPath, "utf8");

    // Test jobs and e2e shards regenerate and read the template at the same time: publish it with a rename.
    const temporaryPath = `${outputPath}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.rmSync(temporaryPath, { force: true });
    try {
        const db = new BunDatabase(temporaryPath, { create: true, strict: true });
        try {
            // The template is disposable, and an fsync per statement costs seconds on a source run's first start.
            db.run("PRAGMA synchronous = OFF");
            applySqlFile(db, sql);

            const result = db
                .query('INSERT INTO setting ("key", value) VALUES (?, ?)')
                .run(SCHEMA_VERSION_KEY, String(LATEST_SCHEMA_VERSION));

            if (!result || Number(result.changes) !== 1) {
                throw new Error(`Failed to seed ${SCHEMA_VERSION_KEY} into generated out/kuma.db`);
            }

            const seeded = db
                .query<{ value: string }, [string]>('SELECT value FROM setting WHERE "key" = ?')
                .get(SCHEMA_VERSION_KEY)?.value;
            if (seeded !== String(LATEST_SCHEMA_VERSION)) {
                throw new Error(
                    `Expected ${SCHEMA_VERSION_KEY}=${LATEST_SCHEMA_VERSION} after generation, got ${seeded}`
                );
            }
        } finally {
            db.close();
        }

        fs.renameSync(temporaryPath, outputPath);
    } finally {
        fs.rmSync(temporaryPath, { force: true });
    }

    console.log(`Generated ${outputPath} from ${schemaPath}`);
}

main();
