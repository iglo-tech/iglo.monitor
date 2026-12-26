import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { GameDig } from "gamedig";
import { asClass } from "@/../test/prepared-checks";
import { UP } from "@/constants";
import { gameDigCheck } from "@/server/monitor-types/gamedig";

const gameDig = asClass(gameDigCheck);

describe("GameDig against a local server", () => {
    test("reads the XML status of a Farming Simulator server", async () => {
        const requests: Array<string> = [];
        const status = `<?xml version="1.0" encoding="utf-8" standalone="no" ?>
<Server game="Farming Simulator 22" version="1.9.0.0" name="Björn &amp; Co &lt;1&gt;" mapName="Erlengrat">
    <Slots capacity="16" numUsed="1">
        <Player isUsed="true" isAdmin="false" uptime="12" x="1.5" y="2" z="-3">007</Player>
        <Player isUsed="false"/>
    </Slots>
    <Mods>
        <Mod name="FS22_a" author="A" version="1.0.0.0" hash="1">First</Mod>
        <Mod name="FS22_b" author="B" version="1.0.0.0" hash="2">Second</Mod>
    </Mods>
</Server>`;
        using server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch(request) {
                requests.push(request.url);
                return new Response(status, { headers: { "Content-Type": "application/xml" } });
            },
        });
        const beat = {};

        await gameDig.check(
            { hostname: "127.0.0.1", port: server.port, game: "farmingsimulator22", gamedigToken: "code" },
            beat
        );

        expect(beat).toMatchObject({ status: UP, msg: "Björn & Co <1>" });
        expect(requests).toEqual([expect.stringContaining("/feed/dedicated-server-stats.xml?code=code")]);
    });

    test("fails when the server cannot be reached", async () => {
        const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
        const { port } = closed;
        await closed.stop(true);
        const monitor = { hostname: "127.0.0.1", port, game: "minecraft", gamedigGivenPortOnly: true };
        await expect(gameDig.check({ ...monitor, timeout: 2 })).rejects.toThrow("Failed all");
    });
});

describe("GameDig and its driver", () => {
    const query = spyOn(GameDig, "query");

    beforeEach(() => {
        query.mockReset();
        query.mockResolvedValue({ name: "Test Server", ping: 42 });
    });

    afterAll(() => query.mockRestore());

    test("is up with the name and the ping of the server", async () => {
        const beat = {};
        await gameDig.check({ hostname: "127.0.0.1", port: 25_565, game: "minecraft" }, beat);
        expect(beat).toEqual({ status: UP, msg: "Test Server", ping: 42 });
    });

    test.each(["localhost", "192.168.1.100", "::1"])("passes the host %s as it is stored", async (hostname) => {
        await gameDig.check({
            hostname,
            port: 27_015,
            game: "valve",
            gamedigGivenPortOnly: true,
            timeout: 3,
        });
        expect(query).toHaveBeenCalledTimes(1);
        expect(query).toHaveBeenCalledWith({
            type: "valve",
            host: hostname,
            port: 27_015,
            givenPortOnly: true,
            socketTimeout: 3000,
            attemptTimeout: 3000,
        });
    });

    test("passes a token only if there is one", async () => {
        await gameDig.check({ hostname: "localhost", game: "valve", gamedigToken: "" });
        expect(query.mock.lastCall?.[0]).not.toHaveProperty("token");
        await gameDig.check({ hostname: "localhost", game: "valve", gamedigToken: "code" });
        expect(query.mock.lastCall?.[0]).toHaveProperty("token", "code");
    });

    test("fails with the message of the driver and without its stack", async () => {
        const failure = new Error("Failed all 1 attempts");
        failure.stack = "every attempt";
        query.mockRejectedValue(failure);
        const error: unknown = await gameDig
            .check({ hostname: "localhost", game: "valve" })
            .catch((error_: unknown) => error_);
        expect(error).toHaveProperty("message", "Failed all 1 attempts");
        expect(error).not.toHaveProperty("stack", "every attempt");
    });

    test("a stop does not wait for the driver", async () => {
        const { promise } = Promise.withResolvers<never>();
        query.mockReturnValue(promise);
        const stop = new AbortController();
        const checking = gameDig.check({ hostname: "localhost", game: "valve" }, {}, undefined, stop.signal);
        stop.abort();
        await expect(checking).rejects.toThrow();
    });
});
