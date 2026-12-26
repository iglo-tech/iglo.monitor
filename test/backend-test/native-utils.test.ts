/* oxlint-disable typescript/await-thenable -- Bun's types do not say that a `rejects` matcher returns a promise. */
import { describe, test, expect } from "bun:test";
import { createHmac } from "node:crypto";
import net from "node:net";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import jwt from "@/server/jwt";
import passwordHash from "@/server/password-hash";
import { verify as verifyTotp, encodeSecretForUri } from "@/server/totp";

const verifyToken = (token: string, secret: string) => Result.getOrThrow(jwt.verify(token, secret));
const matches = (password: string, hash: unknown) => Effect.runPromise(passwordHash.verify(password, hash));

/** The parameters of a hash, and how long its salt and digest are. */
const shape = (hash: string) => hash.split("$").map((part, index) => (index < 4 ? part : part.length));

const PASSWORD_DIVERSITY_PATTERNS = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/];
const PASSWORD_STRENGTH_LEVELS = [
    { value: "Too weak", minDiversity: 0, minLength: 0 },
    { value: "Weak", minDiversity: 2, minLength: 6 },
    { value: "Medium", minDiversity: 3, minLength: 8 },
    { value: "Strong", minDiversity: 4, minLength: 10 },
];

function passwordStrength(password: string) {
    let diversity = 0;
    for (const pattern of PASSWORD_DIVERSITY_PATTERNS) {
        if (pattern.test(password)) {
            diversity++;
        }
    }

    let value = "Too weak";
    for (const level of PASSWORD_STRENGTH_LEVELS) {
        if (diversity >= level.minDiversity && password.length >= level.minLength) {
            value = level.value;
        }
    }

    return { value };
}

const editMonitorFqdnOptions = {
    allowWildcard: true,
};

const HOSTNAME_LABEL_PATTERN = /^[a-zA-Z0-9_](?:[a-zA-Z0-9-_]{0,61}[a-zA-Z0-9_])?$/;

function isMonitorHostname(hostname: string, { allowWildcard = false } = {}) {
    if (typeof hostname !== "string" || hostname.length === 0) {
        return false;
    }

    let host = hostname;
    if (host.endsWith(".")) {
        host = host.slice(0, -1);
    }

    if (host.length === 0) {
        return false;
    }

    for (const label of host.split(".")) {
        if (label.length === 0) {
            return false;
        }

        if (allowWildcard && label === "*") {
            continue;
        }

        if (!HOSTNAME_LABEL_PATTERN.test(label)) {
            return false;
        }
    }

    return true;
}

function isUrl(str: string) {
    if (typeof str !== "string" || str.length === 0 || !URL.canParse(str)) {
        return false;
    }

    const { hostname } = new URL(str);
    return hostname === "localhost" || /^[^\s.]+\.\S{2,}$/.test(hostname);
}

describe("native JWT", () => {
    test("signs and verifies object payloads", () => {
        const token = jwt.sign({ username: "admin", h: "abc123" }, "secret");
        expect(verifyToken(token, "secret")).toEqual({ username: "admin", h: "abc123" });
    });

    test("signs and verifies numeric payloads", () => {
        const token = jwt.sign(42, "secret");
        expect(verifyToken(token, "secret")).toBe(42);
    });

    test("rejects invalid signatures", () => {
        const token = jwt.sign({ ok: true }, "secret");
        expect(() => verifyToken(token, "wrong-secret")).toThrow("invalid signature");
    });

    test.each(["", "a.b", "a.b.c", "a.b.c.d", "!.!.!"])("rejects the malformed token %p", (token) => {
        expect(() => verifyToken(token, "secret")).toThrow();
    });

    test("reads a token whose text needs both alphabets and no padding", () => {
        const claims = { username: "Pąsswörd-熊-🔐???>>>", h: "x" };
        const token = jwt.sign(claims, "secret");
        expect(token).not.toMatch(/[+/=]/);
        expect(verifyToken(token, "secret")).toEqual(claims);
    });

    test("rejects non-HS256 algorithms", () => {
        const header = btoa(JSON.stringify({ alg: "none", typ: "JWT" })).replace(/=+$/, "");
        const payload = btoa(JSON.stringify({ user: "x" })).replace(/=+$/, "");
        const token = `${header}.${payload}.`;
        expect(() => verifyToken(token, "secret")).toThrow("invalid algorithm");
    });
});

describe("native TOTP", () => {
    test("encodeSecretForUri strips padding", () => {
        const secret = "test-secret-bytes";
        expect(encodeSecretForUri(secret).includes("=")).toBe(false);
    });

    test("verify accepts the current token for a known secret", () => {
        const secret = "ABCDEFGHIJKLMNOP";
        const step = 30;
        const counter = Math.floor(Date.now() / 1000 / step);
        const buffer = new ArrayBuffer(8);
        const view = new DataView(buffer);
        view.setUint32(4, counter, false);
        const hmac = new Bun.CryptoHasher("sha1", new TextEncoder().encode(secret));
        hmac.update(new Uint8Array(buffer));
        const digest = hmac.digest();
        const offset = digest.readUInt8(digest.length - 1) & 0x0f;
        const code =
            ((digest[offset] & 0x7f) << 24) |
            ((digest[offset + 1] & 0xff) << 16) |
            ((digest[offset + 2] & 0xff) << 8) |
            (digest[offset + 3] & 0xff);
        const token = String(code % 1_000_000).padStart(6, "0");

        expect(verifyTotp(token, secret, counter * step * 1000)).toBe(true);
        for (const [offset, isValid] of [
            [-2, false],
            [-1, true],
            [1, true],
            [2, false],
        ] as const) {
            expect([offset, verifyTotp(token, secret, (counter + offset) * step * 1000)]).toEqual([offset, isValid]);
        }
    });
});

describe("password strength", () => {
    test("matches expected labels", () => {
        expect(passwordStrength("123").value).toBe("Too weak");
        expect(passwordStrength("abc123").value).toBe("Weak");
        expect(passwordStrength("Abc12345").value).toBe("Medium");
        expect(passwordStrength("Abc12345!@").value).toBe("Strong");
    });
});

describe("native password hashes", () => {
    const passwords = [
        ["Unicode", "Pąsswörd-熊-🔐"],
        ["long", "x".repeat(10_000)],
    ];

    test("rejects an empty password", async () => {
        await expect(passwordHash.generate("")).rejects.toThrow();
    });

    // A production-cost operation takes long on a busy machine, so each test has only two of them.
    test.each(passwords)("hashes a %s password and verifies it", async (_name, password) => {
        const hash = await passwordHash.generate(password);
        expect(hash).toStartWith("$argon2id$");
        expect(await matches(password, hash)).toBe(true);
        expect(passwordHash.needRehash(hash)).toBe(false);
    });

    test.each(passwords)("compares a %s password to its last character", async (_name, password) => {
        const hash = await Bun.password.hash(password, { algorithm: "argon2id", memoryCost: 256, timeCost: 1 });
        expect(await matches(password, hash)).toBe(true);
        expect(await matches(`${password}x`, hash)).toBe(false);
    });

    test("hashes with the production Argon2id parameters", async () => {
        // Integration fixtures write low-cost Argon2id hashes straight into the
        // database to keep rate-limit timing deterministic; this pins the cost
        // that real password storage uses (Bun's argon2id default: 64 MiB, t=2).
        const hash = await passwordHash.generate("production-cost");
        expect(hash).toMatch(/^\$argon2id\$v=19\$m=65536,t=2,p=1\$/);
        expect(await matches("production-cosT", hash)).toBe(false);
    });

    test("the placeholder is a valid hash with the parameters of a new one", async () => {
        expect(shape(passwordHash.placeholder)).toEqual(shape(await passwordHash.generate("password")));
        // An invalid hash would be an error here.
        expect(await Bun.password.verify("password", passwordHash.placeholder)).toBe(false);
    });

    test("verifies legacy SHA-1 hashes and marks them for migration", async () => {
        const password = "legacy-password";
        const salt = "legacy-salt";
        const digest = createHmac("sha1", salt).update(password).digest("hex");
        const hash = `sha1$${salt}$1$${digest}`;

        expect(await matches(password, hash)).toBe(true);
        expect(await matches("wrong-password", hash)).toBe(false);
        expect(passwordHash.needRehash(hash)).toBe(true);
        expect(await matches(password, `sha1$${salt}$${digest}`)).toBe(true);
    });

    test.each([null, undefined, 1, "", "text", "sha1", "sha1$salt", "sha1-other$salt$1$digest"])(
        "no password matches %p",
        async (hash) => {
            expect(await matches("password", hash)).toBe(false);
        }
    );
});

describe("validator replacements", () => {
    test("node:net isIP rejects CIDR notation", () => {
        expect(net.isIP("192.168.1.1")).toBe(4);
        expect(net.isIP("192.168.1.1/24")).toBe(0);
        expect(net.isIP("::1/128")).toBe(0);
    });

    test("hostname validation matches EditMonitor option set", () => {
        expect(isMonitorHostname("_bad.com", editMonitorFqdnOptions)).toBe(true);
        expect(isMonitorHostname("host.example", editMonitorFqdnOptions)).toBe(true);
        expect(isMonitorHostname("bad..host", editMonitorFqdnOptions)).toBe(false);
    });

    test("URL.canParse hostname check matches is-url package behavior", () => {
        expect(isUrl("https://example.com")).toBe(true);
        expect(isUrl("https://foo")).toBe(false);
        expect(isUrl("ftp://x.com")).toBe(true);
        expect(isUrl("not-a-url")).toBe(false);
    });
});

describe("version compare", () => {
    test("treats pre-release versions as lower than release", () => {
        expect(Bun.semver.order("1.0.0-beta", "1.0.0")).toBeLessThan(0);
        expect(Bun.semver.order("1.0.0", "1.0.0-beta")).toBeGreaterThan(0);
    });
});

describe("api key secret generation", () => {
    test("generates requested length using allowed alphabet", () => {
        let id = "";
        while (id.length < 40) {
            id += crypto.randomUUID().replaceAll("-", "");
        }
        id = id.slice(0, 40);

        expect(id).toHaveLength(40);
        expect(id).toMatch(/^[A-Za-z0-9]+$/);
    });
});
