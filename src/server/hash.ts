import crypto from "node:crypto";

export const SHAKE256_LENGTH = 16;

export function shake256(data: unknown, length: number) {
    if (!data) {
        return "";
    }

    return crypto.createHash("shake256", { outputLength: length }).update(String(data)).digest("hex");
}
