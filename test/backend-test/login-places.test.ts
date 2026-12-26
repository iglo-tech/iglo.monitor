import { describe, expect, test } from "bun:test";
import { findOverdue, findSurplus } from "@/server/login-places";
import type { Waiting } from "@/server/login-places";
import { MessagePieces } from "@/server/message-pieces";

const now = 1_000_000;
const limits = { total: 6, perAddress: 3 };

/** A connection without a login that is this many seconds old. */
const waiting = (address: string, age: number, more: Partial<Waiting> = {}): Waiting => ({
    connected: true,
    userID: null,
    withoutLoginSince: now - age * 1000,
    runningEvents: 0,
    hasToRenew: false,
    pieces: new MessagePieces(),
    client: { conn: { remoteAddress: address } },
    ...more,
});

const surplusAmong = (others: Array<Waiting>, newest: Waiting) => findSurplus([...others, newest], newest, limits);

describe("a new connection", () => {
    test("needs no other place while there are enough, and logged-in clients take none", () => {
        const others = [waiting("a", 9), waiting("a", 8), waiting("b", 7), waiting("b", 6), waiting("c", 9)];
        const loggedIn = Array.from({ length: 20 }, () => waiting("a", 9, { userID: 1 }));
        expect(surplusAmong([...others, ...loggedIn], waiting("a", 0))).toBeUndefined();
    });

    test("does not count one that is already ending", () => {
        const ending = waiting("a", 90, { connected: false });
        const next = waiting("a", 80);
        expect(surplusAmong([ending, next, waiting("a", 70)], waiting("a", 0))).toBeUndefined();
        expect(surplusAmong([ending, next, waiting("a", 70), waiting("a", 60)], waiting("a", 0))).toBe(next);
    });

    test("takes the oldest place of its own address, by network for IPv6", () => {
        const oldest = waiting("2001:db8::1", 90);
        const others = [waiting("b", 99), waiting("2001:db8::2", 80), oldest, waiting("2001:db8::3", 70)];
        expect(surplusAmong(others, waiting("2001:db8::4", 0))).toBe(oldest);
    });

    test("takes the oldest place of the address with the most if all are taken", () => {
        const oldest = waiting("a", 50);
        const others = [
            waiting("b", 99),
            waiting("a", 40),
            oldest,
            waiting("a", 30),
            waiting("c", 98),
            waiting("d", 97),
        ];
        expect(surplusAmong(others, waiting("e", 0))).toBe(oldest);
    });

    test("takes the oldest place of all if no address has more than the others", () => {
        const oldest = waiting("c", 99);
        const others = [
            waiting("a", 50),
            waiting("b", 60),
            oldest,
            waiting("d", 70),
            waiting("e", 80),
            waiting("f", 90),
        ];
        expect(surplusAmong(others, waiting("g", 0))).toBe(oldest);
    });

    test("takes no place of one whose event runs, and goes itself if there is no other", () => {
        const next = waiting("a", 6);
        const busy = () => waiting("a", 99, { runningEvents: 1 });
        const newest = waiting("a", 0);
        expect(surplusAmong([busy(), next, waiting("a", 4)], newest)).toBe(next);
        expect(surplusAmong([busy(), busy(), busy()], newest)).toBe(newest);
    });
});

test("a connection has to renew after five minutes without a login, and ends if it does not", () => {
    const pieces = new MessagePieces();
    pieces.add(Buffer.of(1, 1), 1, now - 60_001);
    const late = waiting("a", 301);
    const ignoring = waiting("a", 311, { hasToRenew: true });
    const stuck = waiting("a", 1, { userID: 1, pieces });
    const others = [
        waiting("a", 300),
        waiting("a", 400, { runningEvents: 1 }),
        waiting("a", 400, { runningEvents: 1, hasToRenew: true }),
        waiting("a", 999, { userID: 1 }),
    ];
    expect(findOverdue([...others, late, ignoring, stuck], now)).toEqual({ toRenew: [late], toEnd: [ignoring, stuck] });
});
