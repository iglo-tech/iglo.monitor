import { logSettings } from "@/server/logger";

export class TimeLogger {
    readonly #startTime = Date.now();

    print(name: string) {
        if (logSettings.printTimings) {
            console.log(`${name}: ${Date.now() - this.#startTime}ms`);
        }
    }
}
