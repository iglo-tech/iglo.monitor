import fs from "node:fs";
import { SQLiteStore } from "@/server/sqlite-store";

const hold = process.env.TEST_HOLD ?? "";
const original = Object.getOwnPropertyDescriptor(SQLiteStore.prototype, "findOne");
Object.defineProperty(SQLiteStore.prototype, "originalFindOne", original ?? {});

/** A lookup of any user waits as long as the file in TEST_HOLD exists. */
SQLiteStore.prototype.findOne = async function slowFindOne(
    this: SQLiteStore & { originalFindOne?: SQLiteStore["findOne"] },
    table,
    condition,
    params
) {
    if (table === "user" && condition === undefined && fs.existsSync(hold)) {
        fs.writeFileSync(`${hold}.reached`, "");
        while (fs.existsSync(hold)) {
            await Bun.sleep(10);
        }
    }
    return this.originalFindOne?.(table, condition, params) ?? null;
};
