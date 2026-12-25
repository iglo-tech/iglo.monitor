import { promisify } from "node:util";
import zlib from "node:zlib";

// Both run in the thread pool, so that a long response does not hold up the server.
const compress = promisify(zlib.brotliCompress);
const decompress = promisify(zlib.brotliDecompress);

function textOf(data: unknown) {
    if (typeof data === "string") {
        return data;
    }
    try {
        return JSON.stringify(data);
    } catch {
        return String(data);
    }
}

/** What an answer looks like in the database: cut to this length, compressed, and as Base64. */
export async function packResponse(data: unknown, maxLength: number) {
    const text = textOf(data);
    const kept = text.length > maxLength ? `${text.slice(0, maxLength)}... (truncated)` : text;
    return (await compress(Buffer.from(kept, "utf8"))).toString("base64");
}

/** The text of a stored answer. Old versions stored some of them as they were. */
export async function unpackResponse(response: string | null | undefined) {
    if (!response) {
        return response;
    }
    try {
        return (await decompress(Buffer.from(response, "base64"))).toString("utf8");
    } catch {
        return response;
    }
}
