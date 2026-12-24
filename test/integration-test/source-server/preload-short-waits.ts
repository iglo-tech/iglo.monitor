const wait = globalThis.setTimeout;

/** A wait of 1 to 3 minutes takes 1 to 3 thousandths of that. */
globalThis.setTimeout = Object.assign(
    (callback: (...args: Array<unknown>) => void, delay = 0, ...args: Array<unknown>) =>
        wait(callback, delay > 60_000 && delay <= 180_000 ? delay / 1000 : delay, ...args),
    wait
);
