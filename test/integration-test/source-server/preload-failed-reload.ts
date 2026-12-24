import fs from "node:fs";
import { SQLiteStore } from "@/server/sqlite-store";

type Find = SQLiteStore["find"];

const method: (store: SQLiteStore, name: "find") => Find = Reflect.get;
const call: (find: Find, store: SQLiteStore, args: Parameters<Find>) => ReturnType<Find> = Reflect.apply;
const find = method(SQLiteStore.prototype, "find");
const file = process.env.TEST_HOLD ?? "";

/** While the file in TEST_HOLD exists, reading the monitors waits until it is gone, and fails then. */
SQLiteStore.prototype.find = async function hold(this: SQLiteStore, ...args) {
    if (args[0] === "monitor" && fs.existsSync(file)) {
        console.log("Reading the monitors is held");
        while (fs.existsSync(file)) {
            await Bun.sleep(20);
        }
        throw new Error("refused by the test");
    }
    return call(find, this, args);
};
