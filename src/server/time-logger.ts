import { logSettings } from "@/server/logger";

export class TimeLogger {
    readonly #startTime = Date.now();

    print(name: string) {
        if (logSettings.printTimings) {
            // oxlint-disable-next-line no-console -- Prints without the logger until #114 replaces it.
            console.log(`${name}: ${Date.now() - this.#startTime}ms`);
        }
    }
}
