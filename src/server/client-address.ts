import { isIPv6 } from "node:net";

/**
 * The address of the client that sent a request.
 * @param peer Address of the other end of the connection, which can be a reverse proxy
 * @param headers Headers of the request, with names in lower case
 */
export function clientAddress(
    peer: string,
    headers: Readonly<Record<string, string | undefined>>,
    trustsProxy: boolean
): string {
    const direct = peer.replace(/^::ffff:/, "");
    if (!trustsProxy) {
        return direct;
    }
    return headers["x-forwarded-for"]?.split(",")[0]?.trim() || headers["x-real-ip"] || direct;
}

/**
 * What the limit of an address counts by. One person can have a whole /64 network of IPv6 addresses. An IPv4 address
 * stays as it is, also inside an IPv6 address, and so does a text that is no address.
 */
export function limitedAddress(address: string): string {
    const [withoutZone = ""] = address.split("%");
    if (!isIPv6(withoutZone)) {
        return address;
    }
    // The last 32 bits can be written as an IPv4 address.
    const hex = withoutZone.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, ...parts: Array<string>) => {
        const [a = 0, b = 0, c = 0, d = 0] = parts.slice(0, 4).map(Number);
        return `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    });
    const [before = [], after = []] = hex.split("::").map((half) =>
        half
            .split(":")
            .filter(Boolean)
            .map((group) => Number.parseInt(group, 16))
    );
    const zeros = Array.from({ length: 8 - before.length - after.length }, () => 0);
    const values = [...before, ...zeros, ...after];
    const groups = values.map((value) => value.toString(16));
    if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
        return values
            .slice(6)
            .flatMap((value) => [value >> 8, value & 255])
            .join(".");
    }
    return `${groups.slice(0, 4).join(":")}::/64`;
}
