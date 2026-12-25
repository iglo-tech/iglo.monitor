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
