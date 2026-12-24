import fs from "node:fs";
import { SQLiteStore } from "@/server/sqlite-store";

type Exec = (sql: string, params?: Array<unknown>) => Promise<void>;
const original: TypedPropertyDescriptor<Exec> | undefined = Object.getOwnPropertyDescriptor(
    SQLiteStore.prototype,
    "exec"
);
const exec = original?.value;
if (!exec) {
    throw new Error("The store has no exec");
}
const apply: (target: Exec, store: SQLiteStore, args: Parameters<Exec>) => Promise<void> = Reflect.apply;

/** Holds back the write that pauses a monitor for as long as the file in TEST_HOLD exists. */
SQLiteStore.prototype.exec = async function heldExec(this: SQLiteStore, ...args) {
    while (args[0].startsWith("UPDATE monitor SET active = 0") && fs.existsSync(process.env.TEST_HOLD ?? "")) {
        await Bun.sleep(10);
    }
    return apply(exec, this, args);
};
