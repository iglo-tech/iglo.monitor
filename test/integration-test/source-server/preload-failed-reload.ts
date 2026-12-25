import fs from "node:fs";
import { SQLiteStore } from "@/server/sqlite-store";

type GetAll = SQLiteStore["getAll"];

const method: (store: SQLiteStore, name: "getAll") => GetAll = Reflect.get;
const call: (getAll: GetAll, store: SQLiteStore, args: Parameters<GetAll>) => ReturnType<GetAll> = Reflect.apply;
const getAll = method(SQLiteStore.prototype, "getAll");
const file = process.env.TEST_HOLD ?? "";

/** While the file in TEST_HOLD exists, reading the active monitors waits until it is gone, and fails then. */
SQLiteStore.prototype.getAll = async function hold(this: SQLiteStore, ...args) {
    if (args[0].includes("FROM monitor WHERE active = 1") && fs.existsSync(file)) {
        console.log("Reading the monitors is held");
        while (fs.existsSync(file)) {
            await Bun.sleep(20);
        }
        throw new Error("refused by the test");
    }
    return call(getAll, this, args);
};
