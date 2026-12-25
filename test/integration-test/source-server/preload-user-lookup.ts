import fs from "node:fs";
import { SQLiteStore } from "@/server/sqlite-store";

const hold = process.env.TEST_HOLD ?? "";
const original = Object.getOwnPropertyDescriptor(SQLiteStore.prototype, "getAll");
Object.defineProperty(SQLiteStore.prototype, "originalGetAll", original ?? {});

/** A lookup of any user waits as long as the file in TEST_HOLD exists. */
SQLiteStore.prototype.getAll = async function slowGetAll(
    this: SQLiteStore & { originalGetAll?: SQLiteStore["getAll"] },
    sql,
    params
) {
    if (sql.includes('FROM "user" WHERE TRUE') && fs.existsSync(hold)) {
        fs.writeFileSync(`${hold}.reached`, "");
        while (fs.existsSync(hold)) {
            await Bun.sleep(10);
        }
    }
    return this.originalGetAll?.(sql, params) ?? [];
};
