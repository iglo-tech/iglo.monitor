import crypto from "node:crypto";
import * as Effect from "effect/Effect";

const COST = { memoryCost: 65_536, timeCost: 2 };

/** A hash with the cost of `generate` that no known password matches. */
export const placeholder = `$argon2id$v=19$m=${COST.memoryCost},t=${COST.timeCost},p=1$${"A".repeat(43)}$${"A".repeat(43)}`;

// Bun throws at once for an empty password, and a caller expects a promise.
// oxlint-disable-next-line iglo/no-raw-async -- See above.
export const generate = async (password: string) =>
    await Bun.password.hash(password, { algorithm: "argon2id", ...COST });

/** Whether the password matches the hash. A value that is no hash matches nothing. */
export const verify = (password: string, hash: unknown) =>
    isSHA1(hash)
        ? Effect.sync(() => verifyLegacySHA1(password, hash))
        : Effect.tryPromise(() =>
              Bun.password.verify(password, typeof hash === "string" && hash !== "" ? hash : placeholder)
          ).pipe(
              // The placeholder is checked instead of an unreadable hash.
              Effect.catch(() => Effect.promise(() => Bun.password.verify(password, placeholder)))
          );

function verifyLegacySHA1(password: string, hash: string) {
    const parts = makeLegacySHA1BackwardCompatible(hash).split("$");
    const [algorithm, salt, iterations, digest] = parts;
    if (algorithm !== "sha1" || salt === undefined || digest === undefined || parts.length !== 4) {
        return false;
    }

    let candidate = password;
    for (let i = 0; i < Number(iterations); i++) {
        candidate = crypto.createHmac(algorithm, salt).update(candidate).digest("hex");
    }
    if (candidate.length !== digest.length) {
        return false;
    }

    return crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(digest));
}

function makeLegacySHA1BackwardCompatible(hash: string) {
    const parts = hash.split("$");
    if (parts.length === 3) {
        parts.splice(2, 0, "1");
        return parts.join("$");
    }
    return hash;
}

function isSHA1(hash: unknown): hash is string {
    return typeof hash === "string" && hash.startsWith("sha1");
}

/** Whether the hash comes from an old version, so that a login should replace it. */
export function needRehash(hash: unknown) {
    return !isBunPasswordHash(hash);
}

function isBunPasswordHash(hash: unknown) {
    return typeof hash === "string" && hash.startsWith("$argon2id$");
}

export default { generate, verify, needRehash, placeholder };
