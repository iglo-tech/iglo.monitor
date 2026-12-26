import { log } from "@/server/logger";

/** Whether a status code is in one of the stored ranges, such as "200" or "200-299". */
export function checkStatusCode(status: number, acceptedCodes: unknown) {
    if (!Array.isArray(acceptedCodes)) {
        return false;
    }
    const ranges: ReadonlyArray<unknown> = acceptedCodes;
    return ranges.some((range) => {
        if (typeof range !== "string") {
            log.error("monitor", `Accepted status code not a string. ${String(range)} is of type ${typeof range}`);
            return false;
        }
        const [from = Number.NaN, to = from, ...others] = range.split("-").map((part) => Number.parseInt(part, 10));
        if (others.length > 0) {
            log.error("monitor", `${range} is not a valid status code range`);
            return false;
        }
        return status >= from && status <= to;
    });
}

/** User and password for HTTP "basic" auth, as in RFC 7617. */
export const encodeBase64 = (user: unknown, pass: unknown) =>
    Buffer.from(`${String(user || "")}:${String(pass || "")}`).toString("base64");

/** Aborts after the time, or after 5 seconds without a usable one. */
export const axiosAbortSignal = (timeoutMs: number) => AbortSignal.timeout(timeoutMs > 0 ? timeoutMs : 5000);
