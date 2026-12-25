const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const STEP_MS = 30_000;

function encodeBase32(bytes: Uint8Array) {
    let bits = 0;
    let value = 0;
    let output = "";

    for (const byte of bytes) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            output += BASE32_ALPHABET.charAt((value >>> (bits - 5)) & 31);
            bits -= 5;
        }
    }
    return bits > 0 ? output + BASE32_ALPHABET.charAt((value << (5 - bits)) & 31) : output;
}

function hotp(secret: string, counter: number) {
    const message = Buffer.alloc(8);
    message.writeBigUInt64BE(BigInt(counter));
    const digest = new Bun.CryptoHasher("sha1", new TextEncoder().encode(secret)).update(message).digest();
    const code = digest.readUInt32BE(digest.readUInt8(digest.length - 1) & 0x0f) & 0x7f_ff_ff_ff;
    return String(code % 1_000_000).padStart(6, "0");
}

/** The secret as an `otpauth` address has it. */
export const encodeSecretForUri = (secret: string) => encodeBase32(new TextEncoder().encode(secret));

/** Whether a code belongs to the secret at this time, or 30 seconds before or after it. */
export function verify(token: string, secret: string, now: number) {
    const counter = Math.floor(now / STEP_MS);
    return [counter - 1, counter, counter + 1].some((step) => hotp(secret, step) === token);
}
