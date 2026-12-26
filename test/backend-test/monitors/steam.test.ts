import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import dns from "node:dns/promises";
import { asClass } from "@/../test/prepared-checks";
import { UP } from "@/constants";
import httpClient from "@/server/http-client";
import { checkFailed } from "@/server/monitor-types/check";
import { makeSteamCheck } from "@/server/monitor-types/steam";
// oxlint-disable-next-line import/no-namespace -- spyOn replaces a function of the module.
import * as pinging from "@/server/ping";

const apiKey = mock(() => Promise.resolve<string | null>("test-steam-api-key"));
const steam = asClass(makeSteamCheck({ get: apiKey }));
const lookup = spyOn(dns, "lookup");
const request = spyOn(httpClient, "get");
const ping = spyOn(pinging, "ping");

const monitor = { hostname: "server.example.com", port: 27_015, timeout: 30 };
const listed = (...servers: Array<unknown>) => ({ data: { response: { servers } } });
const resolveTo = (...addresses: Array<{ address: string; family: number }>) => {
    lookup.mockImplementation(mock().mockResolvedValue(addresses));
};
const sentFilter = () => request.mock.lastCall?.[1]?.params;

beforeEach(() => {
    for (const spy of [lookup, request, ping]) {
        spy.mockReset();
    }
    apiKey.mockResolvedValue("test-steam-api-key");
    resolveTo({ address: "203.0.113.30", family: 4 });
    request.mockImplementation(mock().mockResolvedValue(listed({ name: "Test Steam Server" })));
    ping.mockReturnValue(Effect.succeed(42));
});

afterAll(() => {
    for (const spy of [lookup, request, ping]) {
        spy.mockRestore();
    }
});

describe("Steam", () => {
    test("asks the API for the address of the host, and pings the host", async () => {
        const beat = {};
        await steam.check(monitor, beat);

        expect(beat).toEqual({ status: UP, msg: "Test Steam Server", ping: 42 });
        expect(lookup).toHaveBeenCalledWith("server.example.com", { all: true });
        const [url, options] = request.mock.lastCall ?? [];
        expect(url).toBe("https://api.steampowered.com/IGameServersService/GetServerList/v1/");
        expect(options?.params).toEqual({ filter: String.raw`addr\203.0.113.30:27015`, key: "test-steam-api-key" });
        expect(options?.timeout).toBeWithin(29_000, 30_001);
        const [host, limits] = ping.mock.lastCall ?? [];
        expect(host).toBe("server.example.com");
        expect(limits).toMatchObject({ size: 56, timeout: 2 });
        expect(limits?.deadline).toBeWithin(29, 30.001);
    });

    test("uses the redirects and the packet size of the monitor", async () => {
        await steam.check({ ...monitor, maxredirects: 3, packetSize: 120 });
        expect(request.mock.lastCall?.[1]).toHaveProperty("maxRedirects", 3);
        expect(ping.mock.lastCall?.[1]).toHaveProperty("size", 120);
    });

    test("gives the request and the ping only the time that is left", async () => {
        lookup.mockImplementation(
            mock().mockImplementation(async () => {
                await Bun.sleep(100);
                return [{ address: "203.0.113.30", family: 4 }];
            })
        );
        await steam.check(monitor);
        expect(request.mock.lastCall?.[1]?.timeout).toBeLessThan(29_950);
        expect(ping.mock.lastCall?.[1]?.deadline).toBeLessThan(29.95);
    });

    test.each(["192.0.2.10", "2001:db8::10"])("does not look up the address %s", async (hostname) => {
        await steam.check({ ...monitor, hostname });
        expect(lookup).not.toHaveBeenCalled();
        expect(sentFilter()).toHaveProperty("filter", `addr\\${hostname}:27015`);
    });

    test("prefers an IPv4 address", async () => {
        resolveTo({ address: "2001:db8::20", family: 6 }, { address: "203.0.113.20", family: 4 });
        await steam.check(monitor);
        expect(sentFilter()).toHaveProperty("filter", String.raw`addr\203.0.113.20:27015`);
    });

    test("fails without a key, before it looks up the host", async () => {
        apiKey.mockResolvedValue("");
        await expect(steam.check(monitor)).rejects.toThrow("Steam API Key not found");
        expect(lookup).not.toHaveBeenCalled();
    });

    test("fails when the host has no address", async () => {
        resolveTo();
        await expect(steam.check(monitor)).rejects.toThrow(
            'Unable to resolve Steam server hostname "server.example.com": DNS lookup returned no addresses'
        );
    });

    test("limits the lookup, which cannot be stopped", async () => {
        const { promise } = Promise.withResolvers<never>();
        lookup.mockReturnValue(promise);
        await expect(steam.check({ ...monitor, timeout: 0.05 })).rejects.toThrow("Steam hostname lookup timed out");
        expect(request).not.toHaveBeenCalled();
    });

    test("is up if the server has no name or does not answer the ping", async () => {
        request.mockImplementation(mock().mockResolvedValue(listed({})));
        ping.mockReturnValue(Effect.fail(checkFailed(new Error("no answer"))));
        const beat = {};
        await steam.check(monitor, beat);
        expect(beat).toEqual({ status: UP, msg: null });
    });

    test("a stop ends the request", async () => {
        const started = Promise.withResolvers<AbortSignal | undefined>();
        const { promise } = Promise.withResolvers<never>();
        request.mockImplementation((_url, options) => {
            started.resolve(options?.interruption);
            return promise;
        });
        const stop = new AbortController();
        const checking = steam.check(monitor, {}, undefined, stop.signal);
        const interruption = await started.promise;
        expect(interruption?.aborted).toBe(false);
        stop.abort();
        await expect(checking).rejects.toThrow();
        expect(interruption?.aborted).toBe(true);
        expect(ping).not.toHaveBeenCalled();
    });
});
