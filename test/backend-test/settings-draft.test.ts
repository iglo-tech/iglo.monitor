import { describe, expect, test } from "bun:test";
import { SettingsDraft } from "@/util/settings-draft";
import type { Settings } from "@/util/settings-draft";

const SEQUENCES = 20_000;
const STEPS = 40;
const LAST_WRITE = { page: "page", other: "another tab" };

/** Numbers that are the same for each run, so that a failure can be repeated with its seed. */
function randomNumbers(seed: number) {
    let state = seed;
    return (limit: number) => {
        state = (state + 0x6d_2b_79_f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
    };
}

/**
 * A page with the fields `a` and `b` and a button for `auth`, and a server that handles the requests in the order they
 * arrive. The replies arrive in any order, or never. Requests made without a connection are sent once there is one
 * again, before the login, so the server refuses them.
 */
class Simulation {
    readonly history: Array<string> = [];
    readonly #random: (limit: number) => number;
    readonly #draft = new SettingsDraft();
    readonly #server = new Map<string, Settings[string]>([
        ["a", 1],
        ["b", 1],
        ["auth", false],
    ]);
    readonly #lastWrite = new Map<string, string>();
    /** Settings that the user has changed since the last save of them that the page knows to be successful. */
    readonly #intended = new Set<string>();
    readonly #newestSend = new Map<string, number>();
    readonly #newestSuccess = new Map<string, number>();
    /** Requests on their way. A request answers with what the page does once its reply arrives. */
    #requests: Array<() => () => void> = [];
    /** Requests that wait for a connection, or `null` while there is one. */
    #waiting: Array<() => () => void> | null = null;
    #isLoggedIn = true;
    #replies: Array<() => void> = [];
    #shown: Settings = {};
    /** What the page knows as stored, from the last load or successful save. */
    readonly #known = new Map<string, Settings[string]>();

    constructor(seed: number) {
        this.#random = randomNumbers(seed);
        this.#load();
        this.#settle();
    }

    #send(request: () => () => void) {
        (this.#waiting ?? this.#requests).push(request);
    }

    #edit(key: string, value: number) {
        this.history.push(`edit ${key}=${value}`);
        this.#shown[key] = value;
        this.#intended.add(key);
    }

    #save(isInvalid: boolean) {
        const shown = { ...this.#shown };
        const save = this.#draft.beginSave(shown);
        const keys = Object.keys(save.changed);
        this.history.push(`save ${save.number}${isInvalid ? " (invalid)" : ""} ${JSON.stringify(save.changed)}`);
        for (const key of keys) {
            // A value that the user has not touched can be older than that of another tab.
            expect(this.#intended, `${key} is sent although it was not edited`).toContain(key);
            this.#newestSend.set(key, save.number);
        }
        this.#send(() => {
            const isRefused = isInvalid || !this.#isLoggedIn;
            if (!isRefused) {
                for (const key of keys) {
                    this.#server.set(key, save.changed[key]);
                    this.#lastWrite.set(key, LAST_WRITE.page);
                }
                for (const [key, value] of Object.entries(shown)) {
                    if (this.#lastWrite.get(key) === LAST_WRITE.page) {
                        expect(this.#server.get(key), `${key} was left out of save ${save.number}`).toBe(value);
                    }
                }
            }
            return () => {
                this.history.push(`reply to save ${save.number}: ${isRefused ? "refused" : "stored"}`);
                this.#draft.endSave(save, !isRefused);
                for (const key of keys) {
                    if (!isRefused && save.number > (this.#newestSuccess.get(key) ?? 0)) {
                        this.#newestSuccess.set(key, save.number);
                        this.#known.set(key, shown[key]);
                        if (this.#newestSend.get(key) === save.number && this.#shown[key] === shown[key]) {
                            this.#intended.delete(key);
                        }
                    }
                }
                this.#load();
            };
        });
    }

    /** The button sends its setting on its own, and the page shows it once it is loaded. */
    #pressAuthButton(isPasswordWrong: boolean) {
        const auth = this.#shown.auth !== true;
        this.history.push(`button auth=${auth}${isPasswordWrong ? " (wrong password)" : ""}`);
        this.#send(() => {
            if (this.#isLoggedIn && !isPasswordWrong) {
                this.#server.set("auth", auth);
            }
            return () => this.#load();
        });
    }

    #load() {
        const load = this.#draft.beginLoad();
        this.#send(() => {
            if (!this.#isLoggedIn) {
                return () => this.history.push(`load ${load} refused`);
            }
            const stored = Object.fromEntries(this.#server);
            return () => {
                this.history.push(`load ${load} ${JSON.stringify(stored)}`);
                const before = this.#shown;
                this.#shown = this.#draft.endLoad(load, stored, before);
                for (const key of this.#intended) {
                    if (this.#shown[key] !== before[key]) {
                        this.#intended.delete(key);
                        expect(before[key], `load ${load} replaced an entry of ${key}`).toBe(this.#known.get(key));
                    }
                }
                if (this.#shown !== before) {
                    expect(this.#shown.auth, `load ${load} does not show the stored auth`).toBe(stored.auth);
                    for (const [key, value] of Object.entries(stored)) {
                        this.#known.set(key, value);
                    }
                }
            };
        });
    }

    #handleRequest() {
        const request = this.#requests.shift();
        if (request) {
            this.#replies.push(request());
        }
    }

    #receive(index: number) {
        const [reply] = this.#replies.splice(index, 1);
        reply?.();
    }

    #breakConnection() {
        // The server has handled some of the requests, and their replies are lost too.
        this.history.push("the connection breaks");
        for (let handled = this.#random(this.#requests.length + 1); handled > 0; handled--) {
            this.#handleRequest();
        }
        this.#requests = [];
        this.#replies = [];
        this.#waiting = [];
    }

    #connect(waiting: Array<() => () => void>) {
        this.history.push("the page connects again");
        this.#isLoggedIn = false;
        this.#waiting = null;
        this.#requests = [
            ...waiting,
            () => {
                this.#isLoggedIn = true;
                // The page loads the settings after each login.
                return () => this.#load();
            },
        ];
    }

    #settle() {
        if (this.#waiting) {
            this.#connect(this.#waiting);
        }
        while (this.#requests.length + this.#replies.length > 0) {
            this.#handleRequest();
            this.#receive(0);
        }
    }

    step() {
        const key = this.#random(2) === 0 ? "a" : "b";
        const action = this.#random(20);
        if (action < 5) {
            this.#edit(key, 1 + this.#random(3));
        } else if (action < 8) {
            this.#save(this.#random(4) === 0);
        } else if (action < 9) {
            this.#pressAuthButton(this.#random(2) === 0);
        } else if (action < 11) {
            this.#server.set(key, 1 + this.#random(3));
            this.#lastWrite.set(key, LAST_WRITE.other);
            this.history.push(`another tab saves ${key}=${this.#server.get(key)}`);
        } else if (action < 15) {
            this.#handleRequest();
        } else if (action < 19) {
            this.#receive(this.#random(Math.max(this.#replies.length, 1)));
        } else if (this.#waiting) {
            this.#connect(this.#waiting);
        } else {
            this.#breakConnection();
        }
    }

    /** With no request on its way and a new load, the page shows its entries, and else what is stored. */
    finish() {
        this.#settle();
        this.#save(false);
        this.#settle();
        expect(this.#shown).toEqual(Object.fromEntries(this.#server));
    }
}

function run(seed: number) {
    const simulation = new Simulation(seed);
    try {
        for (let step = 0; step < STEPS; step++) {
            simulation.step();
        }
        simulation.finish();
    } catch (error) {
        throw new Error(`Seed ${seed}:\n${simulation.history.join("\n")}`, { cause: error });
    }
}

describe("settings draft", () => {
    test("the page and the server agree after any order of saves, replies, refusals, losses and loads", () => {
        for (let seed = 1; seed <= SEQUENCES; seed++) {
            run(seed);
        }
        // It takes about a second, but longer than the default limit on a busy machine.
    }, 60_000);

    test("a refusal keeps the entries of the user, and the rest is shown as stored", () => {
        const draft = new SettingsDraft();
        const stored = { a: 1, b: 1 };
        draft.endLoad(draft.beginLoad(), stored, {});
        const shown = { a: 2, b: 1 };
        const save = draft.beginSave(shown);
        expect(save.changed).toEqual({ a: 2 });
        draft.endSave(save, false);
        expect(draft.endLoad(draft.beginLoad(), { ...stored, b: 3 }, shown)).toEqual({ a: 2, b: 3 });
    });

    test("a list that is changed in place after the save is sent again", () => {
        const draft = new SettingsDraft();
        const days = [7];
        draft.endLoad(draft.beginLoad(), { days: [7, 14] }, {});
        const save = draft.beginSave({ days });
        days.push(30);
        expect(save.changed).toEqual({ days: [7] });
        draft.endSave(save, true);
        expect(draft.beginSave({ days }).changed).toEqual({ days: [7, 30] });
    });
});
