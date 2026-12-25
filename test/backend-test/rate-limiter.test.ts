import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { CredentialRateLimiter, KeyedRateLimiter, TokenBucket } from "@/server/rate-limiter";
import { AuthLimits } from "@/server/services/auth-limits";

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

function createLimiter(limits: { tokensPerInterval: number; sourceTokensPerInterval: number }, maxBuckets = 3) {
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
    const limiter = new CredentialRateLimiter({ tokensPerInterval: 3, sourceTokensPerInterval: 2, intervalMs: 1000 });
    const attempt = (identity: string, source: string, now = start) => limiter.take(identity, source, now) >= 0;
    expect([attempt("one", "origin-a"), attempt("two", "origin-a"), attempt("three", "origin-a")]).toEqual([
        true,
        true,
        false,
    ]);
    for (const _ of range(1000)) {
        expect(attempt("admin", "origin-a")).toBe(false);
    }
    // The refused attempts took nothing from the name, and another address is free.
    expect(range(4).map((index) => attempt("admin", `other-${index}`))).toEqual([true, true, true, false]);
    expect(attempt("one", "origin-a", start + 499)).toBe(false);
    expect(attempt("one", "origin-a", start + 500)).toBe(true);
});

describe("a limiter for credentials whose own buckets are all in use", () => {
    test("limits a late identity, and a success of another one does not help it", () => {
        const limiter = createLimiter({ tokensPerInterval: 3, sourceTokensPerInterval: 100 });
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
        const limiter = createLimiter({ tokensPerInterval: 20, sourceTokensPerInterval: 100 });
        const attempts = range(21).map((index) => limiter.take("late", `origin-${index}`, start) >= 0);
        expect(attempts).toEqual([...range(20).map(() => true), false]);
    });

    test("limits an address before it takes anything from an identity", () => {
        const limiter = createLimiter({ tokensPerInterval: 3, sourceTokensPerInterval: 1 }, 1);
        expect(limiter.take("late-one", "origin-a", start)).toBeGreaterThanOrEqual(0);
        expect(limiter.take("late-two", "origin-a", start)).toBeLessThan(0);
        expect(limiter.size).toBe(1);
    });

    test("does not limit by address if there is none", () => {
        const limiter = createLimiter({ tokensPerInterval: 3, sourceTokensPerInterval: 1 });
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
    }).pipe(Effect.provide(Layer.merge(AuthLimits.layer, TestClock.layer())), Effect.runPromise);
    expect(allowed).toEqual([
        [20, 30],
        [20, 30],
        [20, 30],
    ]);
});

test("an address may try to log in 60 times a minute, with any names", async () => {
    const allowed = await Effect.gen(function* () {
        const atOnce = yield* countAllowed(tryAddress, 80);
        yield* TestClock.adjust("10 seconds");
        return [atOnce, yield* countAllowed(tryAddress, 80)];
    }).pipe(Effect.provide(Layer.merge(AuthLimits.layer, TestClock.layer())), Effect.runPromise);
    expect(allowed).toEqual([60, 10]);
});
