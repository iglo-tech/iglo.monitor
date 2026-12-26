import { describe, expect, spyOn, test } from "bun:test";
import dgram from "node:dgram";
import fs from "node:fs";
import radiusProtocol from "radius";
import { RADIUS_ATTRS } from "@/server/radius-attrs";
import { radius } from "@/server/radius";

describe("RADIUS monitor", () => {
    // A compiled binary has no dictionary files next to it. First in the file: the library reads them only once.
    test("talks to a server without reading a dictionary from disk", async () => {
        const server = dgram.createSocket("udp4");
        server.on("message", (packet, sender) => {
            const request = radiusProtocol.decode({ packet, secret: "secret" });
            const response = radiusProtocol.encode_response({
                packet: request,
                code: "Access-Accept",
                secret: "secret",
            });
            server.send(response, sender.port, sender.address);
        });
        await new Promise<void>((resolve) => {
            server.bind(0, "127.0.0.1", resolve);
        });
        const exists = spyOn(fs, "existsSync").mockReturnValue(false);

        try {
            await expect(
                radius("127.0.0.1", "user", "pass", "called", "calling", "secret", server.address().port)
            ).resolves.toMatchObject({ code: "Access-Accept" });
        } finally {
            exists.mockRestore();
            server.close();
        }
    });

    test("uses RFC 2865 attribute names", () => {
        expect(RADIUS_ATTRS.USER_NAME).toBe("User-Name");
        expect(RADIUS_ATTRS.USER_PASSWORD).toBe("User-Password");
        expect(RADIUS_ATTRS.CALLING_STATION_ID).toBe("Calling-Station-Id");
        expect(RADIUS_ATTRS.CALLED_STATION_ID).toBe("Called-Station-Id");
        expect(RADIUS_ATTRS.NAS_IDENTIFIER).toBe("NAS-Identifier");
    });

    test("rejects when radius server is not reachable", async () => {
        await expect(radius("127.0.0.1", "user", "pass", "called", "calling", "secret", 1, 50)).rejects.toThrow(
            /nothing answers on that port, check the server and the port/
        );
    });

    test("gives up a request at once when it is told to", async () => {
        const silent = dgram.createSocket("udp4");
        const received = Promise.withResolvers<void>();
        silent.on("message", () => received.resolve());
        await new Promise<void>((resolve) => {
            silent.bind(0, "127.0.0.1", resolve);
        });
        const stop = new AbortController();
        const { port } = silent.address();
        const request = radius("127.0.0.1", "user", "pass", null, null, "secret", port, 60_000, stop.signal);
        try {
            await received.promise;
            stop.abort();
            await expect(request).rejects.toThrow("The request was given up");
        } finally {
            silent.close();
        }
    });
});
