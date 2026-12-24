// @ts-nocheck

import { describe, test, expect, spyOn } from "bun:test";
import { GameDigMonitorType } from "@/server/monitor-types/gamedig";
import { UP, PENDING } from "@/constants";
import { GameDig } from "gamedig";

describe("GameDig Monitor", () => {
    test("check() reads the XML status of a Farming Simulator server", async () => {
        const requests = [];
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
        const heartbeat = { msg: "", status: PENDING };
        const monitor = { hostname: "127.0.0.1", port: server.port, game: "farmingsimulator22", gamedigToken: "code" };

        await new GameDigMonitorType().check(monitor, heartbeat, {});

        expect(heartbeat).toMatchObject({ status: UP, msg: "Björn & Co <1>" });
        expect(requests).toEqual([expect.stringContaining("/feed/dedicated-server-stats.xml?code=code")]);
    });

    test("check() sets status to UP when Gamedig.query returns valid server response", async () => {
        const gamedigMonitor = new GameDigMonitorType();

        const querySpy = spyOn(GameDig, "query").mockImplementation(async () => {
            return {
                name: "Test Minecraft Server",
                ping: 42,
                players: [],
            };
        });

        const monitor = {
            hostname: "127.0.0.1",
            port: 25565,
            game: "minecraft",
            gamedigGivenPortOnly: true,
        };

        const heartbeat = {
            msg: "",
            status: PENDING,
        };

        try {
            await gamedigMonitor.check(monitor, heartbeat, {});

            expect(heartbeat.status).toBe(UP);
            expect(heartbeat.msg).toBe("Test Minecraft Server");
            expect(heartbeat.ping).toBe(42);
        } finally {
            querySpy.mockRestore();
        }
    });

    test("check() passes hostname directly to GameDig when hostname is not an IP", async () => {
        const gamedigMonitor = new GameDigMonitorType();

        let capturedOptions = null;

        const querySpy = spyOn(GameDig, "query").mockImplementation(async (options) => {
            capturedOptions = options;
            return {
                name: "Test Server",
                ping: 50,
            };
        });

        const monitor = {
            hostname: "localhost",
            port: 25565,
            game: "minecraft",
            gamedigGivenPortOnly: false,
        };

        const heartbeat = {
            msg: "",
            status: PENDING,
        };

        try {
            await gamedigMonitor.check(monitor, heartbeat, {});

            expect(capturedOptions.host).toBe("localhost");
            expect(heartbeat.status).toBe(UP);
            expect(heartbeat.msg).toBe("Test Server");
            expect(heartbeat.ping).toBe(50);
        } finally {
            querySpy.mockRestore();
        }
    });

    test("check() passes IPv4 address directly to GameDig", async () => {
        const gamedigMonitor = new GameDigMonitorType();

        let capturedOptions = null;

        const querySpy = spyOn(GameDig, "query").mockImplementation(async (options) => {
            capturedOptions = options;
            return {
                name: "Test Server",
                ping: 30,
            };
        });

        const monitor = {
            hostname: "192.168.1.100",
            port: 27015,
            game: "valve",
            gamedigGivenPortOnly: true,
        };

        const heartbeat = {
            msg: "",
            status: PENDING,
        };

        try {
            await gamedigMonitor.check(monitor, heartbeat, {});

            expect(capturedOptions.host).toBe("192.168.1.100");
            expect(heartbeat.status).toBe(UP);
        } finally {
            querySpy.mockRestore();
        }
    });

    test("check() passes IPv6 address directly to GameDig", async () => {
        const gamedigMonitor = new GameDigMonitorType();

        let capturedOptions = null;

        const querySpy = spyOn(GameDig, "query").mockImplementation(async (options) => {
            capturedOptions = options;
            return {
                name: "Test Server",
                ping: 30,
            };
        });

        const monitor = {
            hostname: "::1",
            port: 27015,
            game: "valve",
            gamedigGivenPortOnly: true,
        };

        const heartbeat = {
            msg: "",
            status: PENDING,
        };

        try {
            await gamedigMonitor.check(monitor, heartbeat, {});

            expect(capturedOptions.host).toBe("::1");
            expect(heartbeat.status).toBe(UP);
        } finally {
            querySpy.mockRestore();
        }
    });

    test("check() passes correct parameters to Gamedig.query", async () => {
        const gamedigMonitor = new GameDigMonitorType();

        let capturedOptions = null;

        const querySpy = spyOn(GameDig, "query").mockImplementation(async (options) => {
            capturedOptions = options;
            return {
                name: "Test Server",
                ping: 25,
            };
        });

        const monitor = {
            hostname: "192.168.1.100",
            port: 27015,
            game: "valve",
            gamedigGivenPortOnly: true,
            timeout: 3,
        };

        const heartbeat = {
            msg: "",
            status: PENDING,
        };

        try {
            await gamedigMonitor.check(monitor, heartbeat, {});

            expect(capturedOptions.type).toBe("valve");
            expect(capturedOptions.host).toBe("192.168.1.100");
            expect(capturedOptions.port).toBe(27015);
            expect(capturedOptions.givenPortOnly).toBe(true);
            expect(capturedOptions.socketTimeout).toBe(3000);
            expect(capturedOptions.attemptTimeout).toBe(3000);
        } finally {
            querySpy.mockRestore();
        }
    });

    test("check() converts gamedigGivenPortOnly to boolean when value is truthy non-boolean", async () => {
        const gamedigMonitor = new GameDigMonitorType();

        let capturedOptions = null;

        const querySpy = spyOn(GameDig, "query").mockImplementation(async (options) => {
            capturedOptions = options;
            return {
                name: "Test Server",
                ping: 30,
            };
        });

        const monitor = {
            hostname: "127.0.0.1",
            port: 25565,
            game: "minecraft",
            gamedigGivenPortOnly: 1,
        };

        const heartbeat = {
            msg: "",
            status: PENDING,
        };

        try {
            await gamedigMonitor.check(monitor, heartbeat, {});

            expect(capturedOptions.givenPortOnly).toBe(true);
            expect(typeof capturedOptions.givenPortOnly).toBe("boolean");
        } finally {
            querySpy.mockRestore();
        }
    });

    test("check() rejects when game server is unreachable", async () => {
        const gamedigMonitor = new GameDigMonitorType();

        const monitor = {
            hostname: "127.0.0.1",
            port: 54321,
            game: "minecraft",
            gamedigGivenPortOnly: true,
        };

        const heartbeat = {
            msg: "",
            status: PENDING,
        };

        await expect(gamedigMonitor.check(monitor, heartbeat, {})).rejects.toThrow();
    });
});
