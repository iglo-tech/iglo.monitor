import fs from "node:fs";
import { SQLiteStore } from "@/server/sqlite-store";

type Transact = SQLiteStore["transact"];
type Arguments<Result> = Parameters<typeof SQLiteStore.prototype.transact<Result>>;
const read: (prototype: SQLiteStore, name: "transact") => Transact = Reflect.get;
const call: <Result>(method: Transact, owner: SQLiteStore, args: Arguments<Result>) => Promise<Result> = Reflect.apply;
const transact = read(SQLiteStore.prototype, "transact");
const isHeld = () => fs.existsSync(process.env.TEST_HOLD ?? "");

globalThis.AbortController = class extends AbortController {
    override abort(reason?: unknown) {
        super.abort(reason);
        if (reason instanceof Error && reason.message === "Monitor stopped") {
            console.log("The monitor is told to stop");
        }
    }
};

/** Once a heartbeat is stored, no transaction reports its end for as long as the file in TEST_HOLD exists. */
SQLiteStore.prototype.transact = async function heldTransact<Result>(this: SQLiteStore, ...args: Arguments<Result>) {
    const result = await call(transact, this, args);
    if (isHeld() && (await this.getAll("SELECT id FROM heartbeat")).length > 0) {
        console.log("The result is stored");
        while (isHeld()) {
            await Bun.sleep(10);
        }
    }
    return result;
};
