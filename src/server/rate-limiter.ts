const MINUTE_MS = 60_000;

interface Limit {
    readonly tokensPerInterval: number;
    readonly intervalMs?: number;
}

/** A bucket that starts full and refills steadily. The caller gives the time in milliseconds. */
export class TokenBucket {
    readonly #capacity: number;
    readonly #intervalMs: number;
    #tokens: number;
    #lastRefill: number;
    lastUsed: number;

    constructor({ tokensPerInterval, intervalMs = MINUTE_MS }: Limit, now: number) {
        this.#capacity = tokensPerInterval;
        this.#intervalMs = intervalMs;
        this.#tokens = tokensPerInterval;
        this.#lastRefill = now;
        this.lastUsed = now;
    }

    #refill(now: number) {
        const elapsed = now - this.#lastRefill;
        if (elapsed > 0) {
            this.#tokens = Math.min(this.#capacity, this.#tokens + (elapsed / this.#intervalMs) * this.#capacity);
            this.#lastRefill = now;
        }
    }

    /** Takes tokens, also if there are not enough, and returns how many are left. Fewer than none refuses the request. */
    take(count: number, now: number) {
        this.#refill(now);
        this.#tokens -= count;
        return this.#tokens;
    }

    available(now: number) {
        this.#refill(now);
        return this.#tokens;
    }

    isFull(now: number) {
        this.#refill(now);
        return this.#tokens >= this.#capacity;
    }
}

interface KeyedLimit extends Limit {
    readonly maxBuckets?: number;
    /** How long a bucket stays after its last use. */
    readonly bucketTTL?: number;
}

/**
 * A bucket for each key, up to a number of them. A full bucket gives its place to a new key, a used one keeps it, so
 * that nobody can clear a penalty with many other keys.
 */
export class KeyedRateLimiter {
    readonly #limit: Limit;
    readonly #maxBuckets: number;
    readonly #bucketTTL: number;
    /** The one that was used last is at the end. */
    readonly #buckets = new Map<string, TokenBucket>();

    constructor({ maxBuckets = 100, bucketTTL, ...limit }: KeyedLimit) {
        this.#limit = limit;
        this.#maxBuckets = maxBuckets;
        this.#bucketTTL = bucketTTL ?? limit.intervalMs ?? MINUTE_MS;
    }

    get size() {
        return this.#buckets.size;
    }

    has(key: string) {
        return this.#buckets.has(key);
    }

    #removeExpired(now: number) {
        for (const [key, { lastUsed }] of this.#buckets) {
            if (now - lastUsed >= this.#bucketTTL) {
                this.#buckets.delete(key);
            }
        }
    }

    #findFull(now: number) {
        return [...this.#buckets].find(([, bucket]) => bucket.isFull(now))?.[0];
    }

    /** Whether the limiter can remember what this key takes. */
    canPersist(key: string, now: number) {
        this.#removeExpired(now);
        return this.has(key) || this.size < this.#maxBuckets || this.#findFull(now) !== undefined;
    }

    /** The bucket of this key. Making one can replace a full one. */
    bucketOf(key: string, now: number) {
        this.#removeExpired(now);
        const existing = this.#buckets.get(key);
        if (existing === undefined && this.size >= this.#maxBuckets) {
            const full = this.#findFull(now);
            if (full === undefined) {
                return new TokenBucket(this.#limit, now);
            }
            this.#buckets.delete(full);
        }
        const bucket = existing ?? new TokenBucket(this.#limit, now);
        bucket.lastUsed = now;
        this.#buckets.delete(key);
        this.#buckets.set(key, bucket);
        return bucket;
    }

    /** Returns how many tokens are left. Fewer than none refuses the request. */
    take(key: string, now: number, count = 1) {
        return this.bucketOf(key, now).take(count, now);
    }

    reset(key: string) {
        this.#buckets.delete(key);
    }
}

/** A fixed number of buckets that all keys share, so that it never forgets a penalty. */
class SharedRateLimiter {
    readonly #seed = crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;
    readonly #limit: Limit;
    readonly #buckets: Array<TokenBucket | undefined>;

    constructor(limit: Limit, buckets: number) {
        this.#limit = limit;
        this.#buckets = Array.from({ length: buckets });
    }

    #indexOf(key: string) {
        let hash = 2_166_136_261 ^ this.#seed;
        for (const character of key) {
            hash ^= character.charCodeAt(0);
            hash = Math.imul(hash, 16_777_619);
        }
        return (hash >>> 0) % this.#buckets.length;
    }

    bucketOf(key: string, now: number) {
        const index = this.#indexOf(key);
        const bucket = this.#buckets[index] ?? new TokenBucket(this.#limit, now);
        this.#buckets[index] = bucket;
        return bucket;
    }
}

interface CredentialLimit extends KeyedLimit {
    readonly sourceTokensPerInterval: number;
    readonly sharedBuckets?: number;
}

/**
 * Limits the attempts for each address of a client, and for each identity. While the buckets of the identities are all
 * in use, an identity without one is also limited by a bucket that it may share with others. A refused attempt takes
 * nothing, so that a client can continue soon after somebody else stops.
 */
export class CredentialRateLimiter {
    readonly #identities: KeyedRateLimiter;
    readonly #shared: SharedRateLimiter;
    readonly #sources: SharedRateLimiter;

    constructor({ sourceTokensPerInterval, sharedBuckets = 4096, ...limit }: CredentialLimit) {
        this.#identities = new KeyedRateLimiter(limit);
        this.#shared = new SharedRateLimiter(limit, sharedBuckets);
        this.#sources = new SharedRateLimiter({ ...limit, tokensPerInterval: sourceTokensPerInterval }, sharedBuckets);
    }

    get size() {
        return this.#identities.size;
    }

    /** Returns how many tokens are left. Fewer than none refuses the request. */
    take(identity: string, source: string, now: number) {
        const address = source === "" ? undefined : this.#sources.bucketOf(source, now);
        const shared = this.#identities.canPersist(identity, now) ? undefined : this.#shared.bucketOf(identity, now);
        const left = Math.min(...[address, shared].map((bucket) => bucket?.available(now) ?? 1)) - 1;
        if (left < 0) {
            return left;
        }
        const own = this.#identities.bucketOf(identity, now);
        const ownLeft = own.available(now) - 1;
        if (ownLeft >= 0) {
            for (const bucket of [address, shared, own]) {
                bucket?.take(1, now);
            }
        }
        return ownLeft;
    }

    reset(identity: string) {
        this.#identities.reset(identity);
    }
}
