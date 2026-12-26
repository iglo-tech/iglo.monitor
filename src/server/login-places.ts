import type { BunRealtimeSocket } from "@/server/bun-websocket-server";
import { limitedAddress } from "@/server/client-address";

export type Waiting = Pick<
    BunRealtimeSocket,
    "connected" | "userID" | "withoutLoginSince" | "runningEvents" | "hasToRenew" | "pieces"
> & {
    client: { conn: { remoteAddress: string } };
};

export const LOGIN_PLACES = {
    total: 256,
    perAddress: 128,
};

/** In milliseconds. A page that waits for its user opens a new connection after this time. */
const MAX_TIME_WITHOUT_LOGIN = 5 * 60_000;

const addressOf = ({ client }: Waiting) => limitedAddress(client.conn.remoteAddress);

/**
 * The connection that has to go because `newest` came, if there are too many without a login. An address that has too
 * many loses one of its own. If all together are too many, the address with the most loses one. It is always the oldest
 * whose events are done, or else the newest.
 */
export function findSurplus<Socket extends Waiting>(
    sockets: Iterable<Socket>,
    newest: Socket,
    { total, perAddress } = LOGIN_PLACES
): Socket | undefined {
    const waiting = [...sockets].filter(({ connected, userID }) => connected && userID === null);
    const byAddress = new Map<string, Array<Socket>>();
    for (const socket of waiting) {
        const address = addressOf(socket);
        const present = byAddress.get(address);
        if (present === undefined) {
            byAddress.set(address, [socket]);
        } else {
            present.push(socket);
        }
    }
    const own = byAddress.get(addressOf(newest)) ?? [];
    const isOverOwn = own.length > perAddress;
    if (!isOverOwn && waiting.length <= total) {
        return undefined;
    }
    const most = Math.max(...[...byAddress.values()].map(({ length }) => length));
    const candidates = isOverOwn ? own : [...byAddress.values()].filter(({ length }) => length === most).flat();
    return (
        candidates
            .filter((socket) => socket !== newest && socket.runningEvents === 0)
            .sort((a, b) => a.withoutLoginSince - b.withoutLoginSince)[0] ?? newest
    );
}

/** The connections that waited too long, for a login or for the rest of a message. One that did not renew has to end. */
export function findOverdue<Socket extends Waiting>(sockets: Iterable<Socket>, now: number) {
    const all = [...sockets];
    const waiting = all.filter(({ userID, runningEvents }) => userID === null && runningEvents === 0);
    return {
        toRenew: waiting.filter(
            ({ hasToRenew, withoutLoginSince }) => !hasToRenew && now - withoutLoginSince > MAX_TIME_WITHOUT_LOGIN
        ),
        toEnd: all.filter((socket) => socket.pieces.isStale(now) || (socket.hasToRenew && waiting.includes(socket))),
    };
}
