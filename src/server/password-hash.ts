import crypto from "node:crypto";

const COST = { memoryCost: 65_536, timeCost: 2 };

/** A hash with the cost of `generate` that no known password matches. */
export const placeholder = `$argon2id$v=19$m=${COST.memoryCost},t=${COST.timeCost},p=1$${"A".repeat(43)}$${"A".repeat(43)}`;

export async function generate(password: string) {
    return await Bun.password.hash(password, { algorithm: "argon2id", ...COST });
}

/** Whether the password matches the hash. A value that is no hash matches nothing. */
export async function verify(password: string, hash: unknown) {
    if (isSHA1(hash)) {
        return verifyLegacySHA1(password, hash);
    }

    try {
        return await Bun.password.verify(password, typeof hash === "string" && hash !== "" ? hash : placeholder);
    } catch {
        // The placeholder is checked instead of an unreadable hash.
        return await Bun.password.verify(password, placeholder);
    }
}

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
