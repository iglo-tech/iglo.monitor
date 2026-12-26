import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/** Why a token is refused. */
class InvalidToken extends Schema.TaggedError<InvalidToken>()("InvalidToken", { message: Schema.String }) {}

const encode = (bytes: Uint8Array) => bytes.toBase64({ alphabet: "base64url", omitPadding: true });

/** Also accepts the alphabet of plain Base64. */
function decode(text: string) {
    return Uint8Array.fromBase64(text.replaceAll("+", "-").replaceAll("/", "_"), { alphabet: "base64url" });
}

const refuse = (message: string) => Result.fail(new InvalidToken({ message }));
const attempt = <A>(read: () => A) =>
    Result.try({ try: read, catch: () => new InvalidToken({ message: "jwt malformed" }) });
const readPart = (part: string) =>
    attempt(() => {
        const parsed: unknown = JSON.parse(new TextDecoder().decode(decode(part)));
        return parsed;
    });

const encodePart = (value: unknown) => encode(new TextEncoder().encode(JSON.stringify(value)));

const signatureOf = (input: string, secret: string | null) =>
    new Bun.CryptoHasher("sha256", secret ?? undefined).update(input).digest();

/** Signs a payload with HS256. */
export function sign(payload: unknown, secret: string | null) {
    const input = `${encodePart({ alg: "HS256", typ: "JWT" })}.${encodePart(payload)}`;
    return `${input}.${encode(signatureOf(input, secret))}`;
}

/** The payload of a token that was signed with this secret. */
export const verify = (token: string, secret: string | null) =>
    Result.gen(function* () {
        const [header, payload, signature, ...rest] = token.split(".");
        if (header === undefined || payload === undefined || signature === undefined || rest.length > 0) {
            return yield* refuse("jwt malformed");
        }
        const parsed = yield* readPart(header);
        if (typeof parsed !== "object" || parsed === null || !("alg" in parsed) || parsed.alg !== "HS256") {
            return yield* refuse("invalid algorithm");
        }
        const expected = signatureOf(`${header}.${payload}`, secret);
        const actual = yield* attempt(() => decode(signature));
        if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
            return yield* refuse("invalid signature");
        }
        return yield* readPart(payload);
    });

export default { sign, verify };
