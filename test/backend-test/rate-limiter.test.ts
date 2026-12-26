import { describe, expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { CredentialRateLimiter, KeyedRateLimiter, TokenBucket } from "@/server/rate-limiter";
import { AuthLimits } from "@/server/services/auth-limits";

const limits = Layer.provideMerge(AuthLimits.layer, DatabaseMaintenance.layer);

const start = 10_000;
const range = (length: number) => Array.from({ length }, (_, index) => index);

test("a bucket depletes and refills over time, up to its size", () => {
    const bucket = new TokenBucket({ tokensPerInterval: 2, intervalMs: 1000 }, start);
    expect(range(3).map(() => bucket.take(1, start))).toEqual([1, 0, -1]);
    expect(bucket.take(1, start + 2000)).toBe(1);
    // A clock that is set back takes nothing away and gives nothing.
    expect(bucket.take(0, start)).toBe(1);
});

describe("a limiter with a bucket for each key", () => {
    test("isolates the keys and resets one of them", () => {
        const limiter = new KeyedRateLimiter({ tokensPerInterval: 2, intervalMs: 1000 });
        expect(limiter.take("user-a", start, 3)).toBe(-1);
        expect(limiter.take("user-a", start, 0)).toBe(-1);
        expect(limiter.take("user-b", start, 0)).toBe(2);
        limiter.reset("user-a");
        expect(limiter.take("user-a", start, 0)).toBe(2);
    });

    test("replaces only full buckets", () => {
        const limiter = new KeyedRateLimiter({
            tokensPerInterval: 2,
            intervalMs: 1000,
            bucketTTL: 10_000,
            maxBuckets: 3,
        });
        limiter.take("blocked", start, 3);
        for (const key of ["recent", "identity-0", "blocked", "identity-1", "identity-new"]) {
            limiter.take(key, start, 0);
        }
        expect(limiter.size).toBe(3);
        expect(limiter.take("blocked", start, 0)).toBe(-1);
    });

    test("forgets a bucket that was not used for its time", () => {
        const limiter = new KeyedRateLimiter({ tokensPerInterval: 1, intervalMs: 1000, bucketTTL: 5 });
        limiter.take("expired", start, 10);
        expect(limiter.take("expired", start + 4, 0)).toBeLessThan(0);
        expect(limiter.take("expired", start + 9, 0)).toBe(1);
    });

    test("holds 100 buckets if nothing else is asked for", () => {
        const limiter = new KeyedRateLimiter({ tokensPerInterval: 1 });
        for (const index of range(150)) {
            limiter.take(`identity-${index}`, start);
        }
        expect(limiter.size).toBe(100);
        limiter.reset("identity-0");
        expect(limiter.size).toBe(99);
    });

    test.each([
        { capacity: 20, failures: 1 },
        { capacity: 20, failures: 5 },
        { capacity: 20, failures: 19 },
        { capacity: 60, failures: 59 },
        { capacity: 20, failures: 21 },
    ])("keeps a penalty while many other keys come: %p", ({ capacity, failures }) => {
        const limiter = new KeyedRateLimiter({ tokensPerInterval: capacity });
        for (const _ of range(failures)) {
            limiter.take("admin", start);
        }
        for (const index of range(1001)) {
            limiter.take(`churn-${index}`, start);
        }
        expect(limiter.take("admin", start, 0)).toBe(capacity - failures);
        expect(limiter.size).toBe(100);
    });

    test("replaces a used bucket only once it is full again", () => {
        const limiter = new KeyedRateLimiter({ tokensPerInterval: 2, intervalMs: 1000, maxBuckets: 1 });
        limiter.take("partial", start);
        limiter.take("before-full", start + 499);
        expect([limiter.has("partial"), limiter.has("before-full")]).toEqual([true, false]);
        expect(limiter.canPersist("at-full", start + 499)).toBe(false);
        expect(limiter.canPersist("at-full", start + 500)).toBe(true);
        limiter.take("at-full", start + 500);
        expect([limiter.has("partial"), limiter.has("at-full")]).toEqual([false, true]);
    });
});

function createLimiter(limits: { tokensPerInterval: number; source: { tokensPerInterval: number } }, maxBuckets = 3) {
    const limiter = new CredentialRateLimiter({ ...limits, maxBuckets, sharedBuckets: 7 });
    for (const index of range(maxBuckets)) {
        for (const _ of range(limits.tokensPerInterval)) {
            limiter.take(`blocked-${index}`, "", start);
        }
    }
    expect(limiter.size).toBe(maxBuckets);
    return limiter;
}

test("a limiter for credentials always limits an address, and refused attempts do not extend that", () => {
    const limiter = new CredentialRateLimiter({
        tokensPerInterval: 3,
        source: { tokensPerInterval: 2, intervalMs: 1000 },
        intervalMs: 1000,
    });
    const attempt = (identity: string, source: string, now = start) => limiter.take(identity, source, now) >= 0;
    expect([attempt("one", "origin-a"), attempt("two", "origin-a"), attempt("three", "origin-a")]).toEqual([
        true,
        true,
        false,
    ]);
    for (const _ of range(1000)) {
        expect(attempt("admin", "origin-a")).toBe(false);
    }
    // The refused attempts took nothing from the name, and another address is free. Addresses that differ only in their
    // last character never share a bucket, whatever the random seed of the limiter is.
    const others = ["origin-b", "origin-c", "origin-d", "origin-e"];
    expect(others.map((source) => attempt("admin", source))).toEqual([true, true, true, false]);
    expect(attempt("one", "origin-a", start + 499)).toBe(false);
    expect(attempt("one", "origin-a", start + 500)).toBe(true);
});

describe("a limiter for credentials whose own buckets are all in use", () => {
    test("limits a late identity, and a success of another one does not help it", () => {
        const limiter = createLimiter({ tokensPerInterval: 3, source: { tokensPerInterval: 100 } });
        const attempt = () => limiter.take("late-admin", "origin-a", start) >= 0;
        expect(range(4).map(attempt)).toEqual([true, true, true, false]);
        limiter.reset("other-account");
        expect(attempt()).toBe(false);
        expect(limiter.size).toBe(3);
        // Another identity can have the same shared bucket, but not all of them do.
        const others = range(100).map((index) => limiter.take(`real-user-${index}`, `origin-${index}`, start) >= 0);
        expect(others).toContain(true);
    });

    test("limits a late identity across many addresses", () => {
        const limiter = createLimiter({ tokensPerInterval: 20, source: { tokensPerInterval: 100 } });
        const attempts = range(21).map((index) => limiter.take("late", `origin-${index}`, start) >= 0);
        expect(attempts).toEqual([...range(20).map(() => true), false]);
    });

    test("limits an address before it takes anything from an identity", () => {
        const limiter = createLimiter({ tokensPerInterval: 3, source: { tokensPerInterval: 1 } }, 1);
        expect(limiter.take("late-one", "origin-a", start)).toBeGreaterThanOrEqual(0);
        expect(limiter.take("late-two", "origin-a", start)).toBeLessThan(0);
        expect(limiter.size).toBe(1);
    });

    test("does not limit by address if there is none", () => {
        const limiter = createLimiter({ tokensPerInterval: 3, source: { tokensPerInterval: 1 } });
        expect(range(3).map(() => limiter.take("late", "", start) >= 0)).toEqual([true, true, true]);
    });
});

/** Runs with a clock that stands still, and returns how many of the attempts were allowed. */
const countAllowed = (attempt: (limits: AuthLimits["Service"]) => Effect.Effect<void, unknown>, attempts: number) =>
    Effect.forEach(range(attempts), () => AuthLimits.use((limits) => Effect.isSuccess(attempt(limits)))).pipe(
        Effect.map((results) => results.filter(Boolean).length)
    );

const tryLogin = (limits: AuthLimits["Service"]) => limits.tryLogin("admin", "");
const tryAddress = (limits: AuthLimits["Service"]) => limits.tryLogin(crypto.randomUUID(), "origin");
const tryAccount = (limits: AuthLimits["Service"]) => limits.tryAccount(1);

test("a name may be tried 20 times a minute and an account 30 times, and a success ends the penalty", async () => {
    const allowed = await Effect.gen(function* () {
        const limits = yield* AuthLimits;
        const atOnce = [yield* countAllowed(tryLogin, 40), yield* countAllowed(tryAccount, 40)];
        expect(yield* Effect.flip(tryLogin(limits))).toMatchObject({ message: "Too frequently, try again later." });
        yield* limits.forgetLogins("admin");
        yield* limits.forgetAccount(1);
        const afterSuccess = [yield* countAllowed(tryLogin, 40), yield* countAllowed(tryAccount, 40)];
        yield* TestClock.adjust("1 minute");
        return [atOnce, afterSuccess, [yield* countAllowed(tryLogin, 40), yield* countAllowed(tryAccount, 40)]];
    }).pipe(Effect.provide(Layer.merge(limits, TestClock.layer())), Effect.runPromise);
    expect(allowed).toEqual([
        [20, 30],
        [20, 30],
        [20, 30],
    ]);
});

test("an address may try to log in 60 times a minute, 20 of them at once, with any names", async () => {
    const allowed = await Effect.gen(function* () {
        const atOnce = yield* countAllowed(tryAddress, 80);
        yield* TestClock.adjust("10 seconds");
        return [atOnce, yield* countAllowed(tryAddress, 80)];
    }).pipe(Effect.provide(Layer.merge(limits, TestClock.layer())), Effect.runPromise);
    expect(allowed).toEqual([20, 10]);
});

const allowedFrom = (addressOf: (index: number) => string) =>
    Effect.forEach(range(40), (index) =>
        AuthLimits.use((limits) => Effect.isSuccess(limits.tryLogin(crypto.randomUUID(), addressOf(index))))
    ).pipe(Effect.map((results) => results.filter(Boolean).length));

test("the addresses of an IPv6 network share the limit, and IPv4 addresses do not", async () => {
    const groups: Array<(index: number) => string> = [
        (index) => `2001:db8:1:2::${index}`,
        (index) => `2001:db8:1:${index + 3}::1`,
        (index) => `203.0.113.${index}`,
        (index) => `::ffff:198.51.100.${index}`,
    ];
    // Each group has its own limiter, because an address of one group can share its bucket with one of another.
    const allowed = await Promise.all(
        groups.map((addressOf) =>
            allowedFrom(addressOf).pipe(Effect.provide(Layer.merge(limits, TestClock.layer())), Effect.runPromise)
        )
    );
    expect(allowed).toEqual([20, 40, 40, 40]);
});

/** The seconds until the person may log in, if they try every second after others tried their name for an hour. */
const secondsUntilLogin = (addresses: number) =>
    Effect.gen(function* () {
        const limits = yield* AuthLimits;
        const attempt = (address: string) => Effect.isSuccess(limits.tryLogin("admin", address));
        let allowed = 0;
        for (const _ of range(3600)) {
            for (const address of range(addresses)) {
                allowed += (yield* attempt(`other-${address}`)) ? 1 : 0;
            }
            yield* TestClock.adjust("1 second");
        }
        let seconds = 0;
        while (!(yield* attempt("home"))) {
            seconds += 1;
            yield* TestClock.adjust("1 second");
        }
        return { allowed, seconds };
    }).pipe(Effect.provide(Layer.merge(limits, TestClock.layer())), Effect.runPromise);

test.each([1, 5])(
    "a name may be tried again seconds after %p other addresses stop, and only 20 times a minute",
    async (addresses) => {
        const { allowed, seconds } = await secondsUntilLogin(addresses);
        expect(allowed).toBeLessThanOrEqual(20 + 60 * 20);
        expect(seconds).toBeLessThanOrEqual(3);
    }
);

test("a refused attempt takes nothing from the name, its shared bucket or the address", () => {
    const limiter = new CredentialRateLimiter({
        tokensPerInterval: 2,
        source: { tokensPerInterval: 4, intervalMs: 1000 },
        intervalMs: 1000,
        maxBuckets: 1,
    });
    const attempts = (count: number, identity: string, source: string, now = start) =>
        range(count).filter(() => limiter.take(identity, source, now) >= 0).length;
    expect(attempts(100, "own", "origin-a")).toBe(2);
    // The only bucket of its own belongs to the first name, so these have a shared one.
    expect(attempts(100, "late", "origin-a")).toBe(2);
    expect(attempts(100, "late", "origin-b")).toBe(0);
    expect(attempts(100, "other", "origin-a")).toBe(0);
    expect(attempts(100, "own", "origin-c", start + 500)).toBe(1);
    expect(attempts(100, "late", "origin-c", start + 500)).toBe(1);
});

test("a jump of the system time neither gives nor takes attempts", async () => {
    const now = spyOn(Date, "now");
    try {
        const allowed = await Effect.gen(function* () {
            const results = [yield* countAllowed(tryLogin, 40)];
            for (const jump of [86_400_000, -86_400_000]) {
                now.mockReturnValue(new Date().getTime() + jump);
                results.push(yield* countAllowed(tryLogin, 40));
            }
            return results;
        }).pipe(Effect.provide(limits), Effect.runPromise);
        expect(allowed).toEqual([20, 0, 0]);
    } finally {
        now.mockRestore();
    }
});

const tryClient = (sessionID: string) => (limits: AuthLimits["Service"]) => limits.tryClient({ userID: 1, sessionID });

test("a client that keeps trying does not extend its penalty, and leaves the other sessions their attempts", async () => {
    await Effect.gen(function* () {
        expect(yield* countAllowed(tryClient("stubborn"), 200)).toBe(30);
        for (const _ of range(4)) {
            yield* TestClock.adjust("1 second");
            yield* countAllowed(tryClient("stubborn"), 50);
        }
        // Two seconds bring one attempt back, whatever was refused before.
        yield* TestClock.adjust("2 seconds");
        expect(yield* countAllowed(tryClient("stubborn"), 5)).toBe(1);
        expect(yield* countAllowed(tryClient("another"), 40)).toBe(30);
    }).pipe(Effect.provide(Layer.merge(limits, TestClock.layer())), Effect.runPromise);
});

test("all sessions of an account together have 120 attempts a minute", async () => {
    await Effect.gen(function* () {
        const allowed = yield* Effect.forEach(range(6), (session) => countAllowed(tryClient(`session ${session}`), 40));
        expect(allowed).toEqual([30, 30, 30, 30, 0, 0]);
        yield* TestClock.adjust("5 seconds");
        expect(yield* countAllowed(tryClient("session 5"), 40)).toBe(10);
    }).pipe(Effect.provide(Layer.merge(limits, TestClock.layer())), Effect.runPromise);
});
