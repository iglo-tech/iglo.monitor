import type * as Schema from "effect/Schema";

const encode = (bytes: Uint8Array) => bytes.toBase64({ alphabet: "base64url", omitPadding: true });
const decodeText = (text: string) => new TextDecoder().decode(decode(text));

/** Also accepts the alphabet of plain Base64. */
function decode(text: string) {
    return Uint8Array.fromBase64(text.replaceAll("+", "-").replaceAll("/", "_"), { alphabet: "base64url" });
}

const parse = (text: string): Schema.Json => JSON.parse(text);

const encodePart = (value: unknown) => encode(new TextEncoder().encode(JSON.stringify(value)));

const signatureOf = (input: string, secret: string | null) =>
    new Bun.CryptoHasher("sha256", secret ?? undefined).update(input).digest();

/** Signs a payload with HS256. */
export function sign(payload: unknown, secret: string | null) {
    const input = `${encodePart({ alg: "HS256", typ: "JWT" })}.${encodePart(payload)}`;
    return `${input}.${encode(signatureOf(input, secret))}`;
}

/** Returns the payload of a token, or throws if it was not signed with this secret. */
export function verify(token: string, secret: string | null): Schema.Json {
    const [header, payload, signature, ...rest] = token.split(".");
    if (header === undefined || payload === undefined || signature === undefined || rest.length > 0) {
        throw new Error("jwt malformed");
    }
    const parsed = parse(decodeText(header));
    if (typeof parsed !== "object" || parsed === null || !("alg" in parsed) || parsed.alg !== "HS256") {
        throw new Error("invalid algorithm");
    }
    const expected = signatureOf(`${header}.${payload}`, secret);
    const actual = decode(signature);
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
        throw new Error("invalid signature");
    }
    return parse(decodeText(payload));
}

export default { sign, verify };
