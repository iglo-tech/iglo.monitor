import { expect, test } from "bun:test";
import { sessionOfToken } from "@/server/auth";
import jwt from "@/server/jwt";

const secret = "test secret";
const claims = { username: "admin", h: "hash", sid: "session" };

test("a login token of this server names its session", () => {
    expect(sessionOfToken(jwt.sign(claims, secret), secret)).toBe("session");
});

test("nothing else has a session", () => {
    const token = jwt.sign(claims, secret);
    const [header, , signature] = token.split(".");
    const changed = Buffer.from(JSON.stringify({ ...claims, sid: "other" })).toString("base64url");
    const others: Array<unknown> = [
        undefined,
        1,
        "",
        "a.b.c",
        `${token}x`,
        `${header}.${changed}.${signature}`,
        jwt.sign(claims, "another secret"),
        // The server signs the ID of a monitor for the name of its screenshot.
        jwt.sign(1, secret),
        jwt.sign({ ...claims, sid: undefined }, secret),
        jwt.sign({ ...claims, sid: "" }, secret),
        jwt.sign({ ...claims, sid: 1 }, secret),
    ];
    expect(others.map((other) => sessionOfToken(other, secret))).toEqual(others.map(() => undefined));
});

test("a server without a secret has made no token", () => {
    expect(sessionOfToken(jwt.sign(claims, null), null)).toBeUndefined();
});
