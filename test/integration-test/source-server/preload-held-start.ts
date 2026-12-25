import fs from "node:fs";
import path from "node:path";
import { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { BackgroundJobs } from "@/server/jobs";
import Monitor from "@/server/model/monitor";
import { Settings } from "@/server/settings";

type Owner = BackgroundJobs | IgloMonitorServer | Settings;
type Method = (this: Owner, ...args: Array<unknown>) => Promise<void>;

const read: (prototype: Owner, name: string) => Method = Reflect.get;
const call: (method: Method, owner: Owner, args: Array<unknown>) => Promise<void> = Reflect.apply;

/** Prints `text` when the method begins. It does not end while the file `held` exists in TEST_HOLD. */
function hold(prototype: Owner, name: string, text: string, held: string) {
    const original = read(prototype, name);
    const replacement: Method = async function replacement(...args) {
        console.log(text);
        await call(original, this, args);
        while (fs.existsSync(path.join(process.env.TEST_HOLD ?? "", held))) {
            await Bun.sleep(20);
        }
    };
    Reflect.set(prototype, name, replacement);
}

hold(BackgroundJobs.prototype, "start", "The jobs start", "jobs");
hold(IgloMonitorServer.prototype, "stop", "The server stops", "stop");

const getSetting = read(Settings.prototype, "get");
const announceVersionCheck: Method = function announceVersionCheck(...args) {
    // Only the version check reads it.
    if (args[0] === "checkUpdate") {
        console.log("The version check starts");
    }
    return call(getSetting, this, args);
};
Reflect.set(Settings.prototype, "get", announceVersionCheck);

// The runner calls it at each start.
const readNormalize: (prototype: Monitor, name: "normalizeRuntimeConfig") => (this: Monitor) => void = Reflect.get;
const normalizeRuntimeConfig = readNormalize(Monitor.prototype, "normalizeRuntimeConfig");
Monitor.prototype.normalizeRuntimeConfig = function announceStart() {
    console.log("A monitor starts");
    normalizeRuntimeConfig.call(this);
};
