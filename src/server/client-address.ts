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
    // The URL has the shortest form of the address, in lower case and without dots.
    const [start = "", end] = new URL(`http://[${withoutZone}]`).hostname.slice(1, -1).split("::");
    const before = start.split(":").filter(Boolean);
    const after = end?.split(":").filter(Boolean) ?? [];
    const groups = [...before, ...Array.from({ length: 8 - before.length - after.length }, () => "0"), ...after];
    if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
        return groups
            .slice(6)
            .map((group) => Number.parseInt(group, 16))
            .flatMap((value) => [value >> 8, value & 255])
            .join(".");
    }
    return `${groups.slice(0, 4).join(":")}::/64`;
}
