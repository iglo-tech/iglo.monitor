import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import dgram from "node:dgram";
import radius from "radius";
import { ContractServer, number, record, string, until } from "./harness";
import type { Client } from "./harness";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

const secret = "radius-contract-secret";
const wrongSecret = "radius-wrong-secret";
const password = "radius-contract-password";
const wrongPassword = "radius-wrong-password";
const longPassword = "radius-long-password-".repeat(7);
/** Vendor-Specific values of vendor 429 that are not split into one-byte types and lengths (RFC 2865, section 5.26). */
const vendorValues = new Map([
    ["vendor-long-types", "000001ad0000900800000001"],
    ["vendor-one-byte", "000001ad07"],
]);

let server: ContractServer;
let client: Client;
const radiusServer = dgram.createSocket("udp4");
/** A port of the same host that nobody asked. */
const stranger = dgram.createSocket("udp4");
const radiusServer6 = dgram.createSocket("udp6");
/** The user names of the requests, in the order they arrived. */
const requests: Array<string> = [];
const notifications: Array<string> = [];

beforeAll(async () => {
    // Accepts the right password and rejects every other one. Some user names get a reply that must not count.
    radiusServer.on("message", (packet, sender) => {
        let request: ReturnType<typeof radius.decode>;
        try {
            request = radius.decode({ packet, secret });
        } catch {
            // Like FreeRADIUS: a request signed with another secret gets no reply.
            requests.push("dropped");
            return;
        }
        const username = String(request.attributes["User-Name"]);
        requests.push(username);
        expect(request.attributes["NAS-Identifier"]).toBe("iglo.monitor");
        // The library refuses a request whose Message-Authenticator is wrong, but not one without it.
        expect(request.attributes["Message-Authenticator"]).toBeDefined();
        if (username === "silent") {
            return;
        }
        const code = request.attributes["User-Password"] === password ? "Access-Accept" : "Access-Reject";
        const reply = (replySecret: string, identifier = request.identifier, replyCode = code) =>
            radius.encode_response({ packet: { ...request, identifier }, code: replyCode, secret: replySecret });
        /** A reply with these attribute bytes as they are, with a correct Response Authenticator. */
        const signed = (
            attributes: Buffer,
            { length = 20 + attributes.length, replyCode = 2, replySecret = secret } = {}
        ) => {
            const datagram = Buffer.concat([
                Buffer.from([replyCode, request.identifier, 0, 0]),
                packet.subarray(4, 20),
                attributes,
            ]);
            datagram.writeUInt16BE(length, 2);
            createHash("md5").update(datagram.subarray(0, length)).update(replySecret).digest().copy(datagram, 4);
            return datagram;
        };
        /** An Access-Accept whose first attribute is a correct Message-Authenticator, followed by these. */
        const authenticated = (more: Buffer) => {
            const attributes = Buffer.concat([Buffer.from([80, 18]), Buffer.alloc(16), more]);
            const unsigned = Buffer.concat([
                Buffer.from([2, request.identifier, 0, 20 + attributes.length]),
                packet.subarray(4, 20),
                attributes,
            ]);
            createHmac("md5", secret).update(unsigned).digest().copy(attributes, 2);
            return signed(attributes);
        };
        /** An Access-Accept whose Response Authenticator is wrong in a way that comparing text does not see. */
        const sameAsText = () => {
            let datagram = signed(Buffer.alloc(0));
            // Neither 0xfe nor 0xff occurs in UTF-8, so both decode to the same replacement character.
            const unprintable = () => datagram.subarray(4, 20).findIndex((byte) => byte >= 0xfe);
            for (let filler = 0; unprintable() < 0; filler++) {
                datagram = signed(Buffer.from([18, 3, filler % 256]));
            }
            const index = 4 + unprintable();
            datagram.writeUInt8(datagram.readUInt8(index) ^ 1, index);
            return datagram;
        };
        const send = (datagram: Buffer, from = radiusServer) => from.send(datagram, sender.port, sender.address);
        if (username === "forged") {
            send(reply(wrongSecret));
        } else if (username === "forged-first") {
            send(reply(wrongSecret));
            send(reply(secret));
        } else if (username === "other-identifier") {
            send(reply(secret, (request.identifier + 1) % 256));
        } else if (username === "other-port") {
            send(reply(secret), stranger);
        } else if (username === "padded") {
            // Octets after the length of the packet are padding.
            send(Buffer.concat([reply(secret), Buffer.alloc(4)]));
        } else if (username === "oversized") {
            // Sixteen Reply-Message attributes of the largest size: 4100 bytes, over the limit of 4096.
            const attribute = Buffer.concat([Buffer.from([18, 255]), Buffer.alloc(253, "a")]);
            send(signed(Buffer.concat(Array.from({ length: 16 }, () => attribute))));
        } else if (username === "overrun") {
            send(signed(Buffer.from([18, 20, 97])));
        } else if (username === "empty-attribute") {
            send(signed(Buffer.from([18, 0, 97])));
        } else if (username === "short") {
            send(reply(secret).subarray(0, 10));
        } else if (username === "length-past-the-end") {
            const datagram = reply(secret);
            datagram.writeUInt16BE(datagram.length + 1, 2);
            send(datagram);
        } else if (username === "length-under-20") {
            send(signed(Buffer.alloc(0), { length: 19 }));
        } else if (username === "wrong-message-authenticator") {
            send(signed(Buffer.concat([Buffer.from([80, 18]), Buffer.alloc(16, 1)])));
        } else if (username === "without-message-authenticator") {
            send(signed(Buffer.alloc(0)));
        } else if (username === "wrong-response-authenticator") {
            send(signed(Buffer.alloc(0), { replySecret: wrongSecret }));
        } else if (username === "same-as-text") {
            send(sameAsText());
        } else if (username === "duplicate-message-authenticator") {
            send(authenticated(Buffer.concat([Buffer.from([80, 18]), Buffer.alloc(16, 1)])));
        } else if (username === "long-message-authenticator") {
            send(signed(Buffer.concat([Buffer.from([80, 19]), Buffer.alloc(17, 1)])));
        } else if (vendorValues.has(username)) {
            const value = Buffer.from(vendorValues.get(username) ?? "", "hex");
            const attribute = Buffer.concat([Buffer.from([26, 2 + value.length]), value]);
            send(signed(attribute, { replyCode: code === "Access-Accept" ? 2 : 3 }));
        } else if (username === "empty-password") {
            const sent = request.raw_attributes.find(([type]) => type === 2)?.[1];
            send(signed(Buffer.alloc(0), { replyCode: sent?.length === 16 ? 2 : 3 }));
        } else if (username === "challenge") {
            send(reply(secret, request.identifier, "Access-Challenge"));
        } else if (username === "other-code") {
            send(reply(secret, request.identifier, "Accounting-Response"));
        } else {
            send(reply(secret));
        }
    });
    radiusServer6.on("message", (packet, sender) => {
        const request = radius.decode({ packet, secret });
        const response = radius.encode_response({ packet: request, code: "Access-Accept", secret });
        radiusServer6.send(response, sender.port, sender.address);
    });
    await new Promise<void>((resolve) => {
        radiusServer6.bind(0, "::1", resolve);
    });
    await new Promise<void>((resolve) => {
        radiusServer.bind(0, "127.0.0.1", resolve);
    });
    // Development mode also prints the debug log.
    ({ server, client } = await ContractServer.startWithAdmin({ env: { NODE_ENV: "development" } }));
    server.outbound.respond = ({ body }) => {
        notifications.push(body);
        return new Response("ok");
    };
});

afterAll(async () => {
    radiusServer.close();
    radiusServer6.close();
    stranger.close();
    await server?.dispose();
});

test("reports what the RADIUS server answers without revealing the password or the secret", async () => {
    const { port } = radiusServer.address();
    const notification = record(
        await client.request(
            "addNotification",
            {
                name: "radius",
                type: "webhook",
                httpMethod: "post",
                webhookContentType: "json",
                webhookURL: "http://hook.test/radius",
            },
            null
        )
    );
    const notificationIDList = { [number(notification.id)]: true };
    /** These get no usable reply, so their request is sent twice. */
    const unanswered = new Set([
        "mismatched",
        "silent",
        "forged",
        "other-identifier",
        "other-port",
        "oversized",
        "overrun",
        "empty-attribute",
        "short",
        "length-past-the-end",
        "length-under-20",
        "wrong-message-authenticator",
        "wrong-response-authenticator",
        "same-as-text",
        "duplicate-message-authenticator",
        "long-message-authenticator",
    ]);
    const check = async (username: string, radiusPassword: string, radiusSecret: string, address = {}) => {
        const reply = record(
            await client.request(
                "add",
                monitorPayload({
                    type: "radius",
                    name: `radius ${username}`,
                    hostname: "127.0.0.1",
                    port,
                    radiusUsername: username,
                    radiusPassword,
                    radiusSecret,
                    radiusCalledStationId: "called",
                    radiusCallingStationId: "calling",
                    // A check that expects a usable reply waits long, so that a slow machine sends nothing again.
                    timeout: unanswered.has(username) ? 2 : 20,
                    notificationIDList,
                    ...address,
                })
            )
        );
        const id = number(reply.monitorID);
        const read = () => server.row("SELECT status, msg FROM heartbeat WHERE monitor_id = ?", id);
        const beat = await until(read, `no heartbeat for ${username}`);
        return { status: number(beat.status), msg: string(beat.msg) };
    };

    expect(await check("accepted", password, secret)).toEqual({ status: 1, msg: "Access-Accept" });
    expect(await check("rejected", wrongPassword, secret)).toEqual({
        status: 0,
        msg: `RADIUS Access-Reject from 127.0.0.1:${port}: check the username and password`,
    });
    const failed = `RADIUS authentication failed for 127.0.0.1:${port}:`;
    const timedOut = {
        status: 0,
        msg: `${failed} RADIUS request timeout after 2 attempts. Check that the server is reachable, that this host is registered as its client and that the shared secret is right`,
    };
    const unverified = {
        status: 0,
        msg: `${failed} Check the RADIUS secret: a reply came that did not match the request or the shared secret (2 attempts)`,
    };
    expect(await check("mismatched", password, wrongSecret)).toEqual(timedOut);
    expect(await check("silent", password, secret)).toEqual(timedOut);
    expect(await check("forged", password, secret)).toEqual(unverified);
    expect(await check("forged-first", password, secret)).toEqual({ status: 1, msg: "Access-Accept" });
    expect(await check("other-identifier", password, secret)).toEqual(unverified);
    expect(await check("padded", password, secret)).toEqual({ status: 1, msg: "Access-Accept" });
    expect(await check("other-port", password, secret)).toEqual(timedOut);
    expect(await check("oversized", password, secret)).toEqual(unverified);
    expect(await check("overrun", password, secret)).toEqual(unverified);
    expect(await check("empty-attribute", password, secret)).toEqual(unverified);
    expect(await check("short", password, secret)).toEqual(unverified);
    expect(await check("length-past-the-end", password, secret)).toEqual(unverified);
    expect(await check("length-under-20", password, secret)).toEqual(unverified);
    expect(await check("wrong-message-authenticator", password, secret)).toEqual(unverified);
    for (const username of [
        "wrong-response-authenticator",
        "same-as-text",
        "duplicate-message-authenticator",
        "long-message-authenticator",
    ]) {
        expect(await check(username, password, secret), username).toEqual(unverified);
    }
    expect(await check("without-message-authenticator", password, secret)).toEqual({ status: 1, msg: "Access-Accept" });
    for (const username of vendorValues.keys()) {
        expect(await check(username, password, secret), username).toEqual({ status: 1, msg: "Access-Accept" });
    }
    expect(await check("vendor-long-types", wrongPassword, secret)).toEqual({
        status: 0,
        msg: `RADIUS Access-Reject from 127.0.0.1:${port}: check the username and password`,
    });
    expect(await check("empty-password", "", secret)).toEqual({ status: 1, msg: "Access-Accept" });
    const noStations = { radiusCalledStationId: null, radiusCallingStationId: null };
    expect(await check("no-station-ids", password, secret, noStations)).toEqual({ status: 1, msg: "Access-Accept" });
    expect(await check("challenge", password, secret)).toEqual({
        status: 0,
        msg: `RADIUS Access-Challenge from 127.0.0.1:${port}: the server asks for more than a password, which the monitor cannot answer`,
    });
    expect(await check("other-code", password, secret)).toEqual({
        status: 0,
        msg: `RADIUS code 5 from 127.0.0.1:${port}`,
    });
    expect(await check("long-password", longPassword, secret)).toEqual({
        status: 0,
        msg: `RADIUS authentication failed for 127.0.0.1:${port}: The password is longer than 128 bytes, the limit of RADIUS`,
    });
    const port6 = radiusServer6.address().port;
    expect(await check("ipv6", password, secret, { hostname: "::1", port: port6 })).toEqual({
        status: 1,
        msg: "Access-Accept",
    });
    expect(requests).toEqual(
        [
            "accepted",
            "rejected",
            "dropped",
            "silent",
            "forged",
            "forged-first",
            "other-identifier",
            "padded",
            "other-port",
            "oversized",
            "overrun",
            "empty-attribute",
            "short",
            "length-past-the-end",
            "length-under-20",
            "wrong-message-authenticator",
            "wrong-response-authenticator",
            "same-as-text",
            "duplicate-message-authenticator",
            "long-message-authenticator",
            "without-message-authenticator",
            "vendor-long-types",
            "vendor-one-byte",
            "vendor-long-types",
            "empty-password",
            "no-station-ids",
            "challenge",
            "other-code",
        ].flatMap((username) =>
            username === "dropped" || unanswered.has(username) ? [username, username] : [username]
        )
    );

    // The first beat of a monitor notifies only when it is down.
    await until(() => notifications.length === 21, "the 21 notifications did not arrive");
    await client.settle();
    const published = {
        heartbeats: JSON.stringify([
            server.query("SELECT * FROM heartbeat"),
            client.events.filter(({ event }) => event.toLowerCase().includes("heartbeat")),
        ]),
        log: server.output(),
        notifications: notifications.join("\n"),
    };
    expect(published.log).toContain("Access-Reject");
    for (const [place, text] of Object.entries(published)) {
        for (const hidden of [secret, wrongSecret, password, wrongPassword, longPassword]) {
            expect(text.includes(hidden), `${hidden} in the ${place}`).toBeFalse();
        }
    }
});
