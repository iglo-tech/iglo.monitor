import fs from "node:fs";
import { HeartbeatDataPlane } from "@/server/heartbeat-data-plane";

type Clear = (this: HeartbeatDataPlane, ...args: Array<unknown>) => Promise<void>;
const read: (prototype: HeartbeatDataPlane, name: string) => Clear = Reflect.get;
const call: (method: Clear, owner: HeartbeatDataPlane, args: Array<unknown>) => Promise<void> = Reflect.apply;

/** Holds back a clearing, whose monitors have stopped by then, for as long as the file in TEST_HOLD exists. */
for (const name of ["clearMonitor", "clearAll"]) {
    const clear = read(HeartbeatDataPlane.prototype, name);
    const heldClear: Clear = async function heldClear(...args) {
        console.log("The clearing starts");
        while (fs.existsSync(process.env.TEST_HOLD ?? "")) {
            await Bun.sleep(10);
        }
        return call(clear, this, args);
    };
    Reflect.set(HeartbeatDataPlane.prototype, name, heldClear);
}
