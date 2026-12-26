import fs from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import { VersionChecker } from "@/server/check-version";
import { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { BackgroundJobs } from "@/server/jobs";
import { MonitorRunner } from "@/server/services/monitor-runner";

type Owner = BackgroundJobs | IgloMonitorServer;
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

const makeVersionChecker = VersionChecker.of;
const announceVersionCheck: typeof makeVersionChecker = (checker) =>
    makeVersionChecker({
        ...checker,
        start: Effect.andThen(
            Effect.sync(() => console.log("The version check starts")),
            checker.start
        ),
    });
Reflect.set(VersionChecker, "of", announceVersionCheck);

const makeRunner = MonitorRunner.of;
const announceStart: typeof makeRunner = (runner) =>
    makeRunner({
        ...runner,
        start: (monitor, options) => {
            console.log("A monitor starts");
            return runner.start(monitor, options);
        },
    });
Reflect.set(MonitorRunner, "of", announceStart);
