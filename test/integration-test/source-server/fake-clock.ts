import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Controls the clock of a server that loads `preload-fake-clock.ts`. It stands still until a test moves it. Waits below
 * 100 ms run in real time, whatever the clock does.
 */
export class FakeClock implements Disposable {
    readonly start = Date.parse("2027-01-15T12:00:00Z");
    readonly #directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-clock-"));
    readonly #socket = path.join(this.#directory, "clock");

    readonly env = {
        BUN_OPTIONS: `--preload=${path.join(import.meta.dirname, "preload-fake-clock.ts")}`,
        TEST_CLOCK: new Date(this.start).toISOString(),
        TEST_CLOCK_SOCKET: this.#socket,
    };

    /** Moves the clock and returns the new time. Everything that is due meanwhile starts at its own time. */
    async advance(seconds: number) {
        const response = await fetch("http://clock/", {
            unix: this.#socket,
            method: "POST",
            body: String(seconds * 1000),
        });
        return Number(await response.text());
    }

    [Symbol.dispose]() {
        fs.rmSync(this.#directory, { recursive: true, force: true });
    }
}
