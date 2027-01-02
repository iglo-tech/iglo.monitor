import { describe, expect, test } from "bun:test";

import * as Effect from "effect/Effect";
import { buildProxyFetchOption, validateProxyDefinition } from "@/server/proxy-validation";
import type { ProxyInput } from "@/server/proxy-validation";

const validate = (proxy: ProxyInput) => Effect.runSync(validateProxyDefinition(proxy));

const validProxy = {
    protocol: "http",
    host: "proxy.example",
    port: 8080,
    auth: false,
    active: true,
    default: false,
};

describe("proxy trust-boundary validation", () => {
    test("accepts every declared protocol and valid DNS, IPv4, and IPv6 hosts", () => {
        for (const protocol of ["http", "https", "socks", "socks5", "socks5h", "socks4"]) {
            expect(validate({ ...validProxy, protocol }).protocol).toBe(protocol);
        }

        for (const [host, normalized] of [
            ["proxy.example", "proxy.example"],
            ["127.0.0.1", "127.0.0.1"],
            ["::1", "::1"],
            ["[2001:db8::1]", "2001:db8::1"],
        ]) {
            expect(validate({ ...validProxy, host }).host).toBe(normalized);
        }
    });

    test("rejects ambiguous hosts and non-integer or out-of-range ports", () => {
        for (const host of [
            "",
            " proxy.example",
            "proxy.example ",
            "proxy host",
            "http://proxy.example",
            "proxy.example/path",
            "user@proxy.example",
            "proxy.example:8080",
            "bad:host",
            "bad..host",
            "-bad.example",
            "[not-ipv6]",
        ]) {
            expect(() => validate({ ...validProxy, host })).toThrow(/proxy host/i);
        }

        for (const port of [null, "8080", 0, -1, 1.5, 65_536]) {
            expect(() => validate({ ...validProxy, port })).toThrow(/proxy port/i);
        }
    });

    test("enforces the UI authentication contract and preserves active false", () => {
        for (const credentials of [
            { username: "", password: "secret" },
            { username: "user", password: "" },
            { username: null, password: "secret" },
            { username: "user", password: null },
        ]) {
            expect(() => validate({ ...validProxy, auth: true, ...credentials })).toThrow(/username and password/i);
        }

        expect(
            validate({
                ...validProxy,
                auth: false,
                username: "stale-user",
                password: "stale-password",
                active: false,
            })
        ).toMatchObject({ username: null, password: null, active: false });
    });

    test("builds URL-safe endpoints and keeps authentication in Bun's proxy-scoped option", () => {
        expect(buildProxyFetchOption(validate({ ...validProxy, host: "::1" }))).toBe("http://[::1]:8080/");

        const username = "u%@:/żółw";
        const password = "p%@:/密碼";
        const option = buildProxyFetchOption(validate({ ...validProxy, auth: true, username, password }));
        if (typeof option === "string") {
            throw new TypeError("Expected the proxy with its headers");
        }
        const serialized = JSON.stringify(option);

        expect(option.url).toBe("http://proxy.example:8080/");
        expect(option.headers["Proxy-Authorization"]).toBe(
            `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`
        );
        expect(serialized).not.toContain(username);
        expect(serialized).not.toContain(password);
        expect(option.url).not.toContain("@");
    });
});
