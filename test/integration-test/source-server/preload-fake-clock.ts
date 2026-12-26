import fs from "node:fs";

const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;
const construct: (target: DateConstructor, args: Array<unknown>) => Date = Reflect.construct;
/**
 * Shorter waits run in real time, because they are not schedules: moving the clock does not end them. A test cannot
 * control something that waits less than this.
 */
const shortestFakeDelay = 100;
/**
 * The server looks this often for connections that waited too long. It reads their age from `performance.now`, which
 * keeps the real time. Moving the clock by days would only repeat this many thousand times.
 */
const connectionCheckDelay = 10_000;
/** A longer delay does not fit into a timer, which then ends at once. */
const longestDelay = 2 ** 31 - 1;
/** Turns of the event loop in which the server does everything that does not wait for an answer from outside. */
const turns = 100;

let now = Date.parse(process.env.TEST_CLOCK ?? "");

class FakeTimer {
    due = 0;
    readonly run: () => void;
    readonly #delay: number;

    constructor(run: () => void, delay: number) {
        this.run = run;
        this.#delay = delay > longestDelay ? 1 : delay;
        this.refresh();
    }

    refresh() {
        timers.delete(this);
        this.due = now + this.#delay;
        timers.add(this);
        return this;
    }

    close() {
        timers.delete(this);
        return this;
    }

    ref() {
        return this;
    }

    unref() {
        return this;
    }

    hasRef() {
        return true;
    }

    [Symbol.dispose]() {
        this.close();
    }
}

/** In the order in which they were set, which is the order of timers that end at the same time. */
const timers = new Set<FakeTimer>();
const anyTimers: Set<unknown> = timers;

function firstDue(end: number) {
    let first: FakeTimer | undefined;
    for (const timer of timers) {
        if (timer.due <= end && (!first || timer.due < first.due)) {
            first = timer;
        }
    }
    return first;
}

async function settle() {
    for (let turn = 0; turn < turns; turn++) {
        await new Promise(setImmediate);
    }
}

/** Moves the clock and runs each timer at its own time, one after the other. */
async function advance(milliseconds: number) {
    await settle();
    const end = now + milliseconds;
    let timer = firstDue(end);
    while (timer) {
        timers.delete(timer);
        now = Math.max(now, timer.due);
        timer.run();
        await settle();
        timer = firstDue(end);
    }
    now = end;
}

Date.now = () => now;
globalThis.Date = new Proxy(Date, {
    construct: (target, args) => construct(target, args.length === 0 ? [now] : args),
});

Object.assign(globalThis, {
    setTimeout: (callback: (...args: Array<unknown>) => void, delay = 0, ...args: Array<unknown>) =>
        delay < shortestFakeDelay || delay === connectionCheckDelay
            ? realSetTimeout(callback, delay, ...args)
            : new FakeTimer(() => callback(...args), delay),
    clearTimeout: (timer?: NodeJS.Timeout) => {
        if (!anyTimers.delete(timer)) {
            realClearTimeout(timer);
        }
    },
});

// Programs that the server starts must keep the real clock, and leave the socket alone.
delete process.env.BUN_OPTIONS;

const socket = process.env.TEST_CLOCK_SOCKET ?? "";
fs.rmSync(socket, { force: true });
Bun.serve({
    unix: socket,
    async fetch(request) {
        await advance(Number(await request.text()));
        return new Response(String(now));
    },
}).unref();
