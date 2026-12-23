import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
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

let server: ContractServer;
let client: Client;
const radiusServer = dgram.createSocket("udp4");
/** The user names of the requests, in the order they arrived. */
const requests: Array<string> = [];
const notifications: Array<string> = [];

beforeAll(async () => {
    // Accepts the right password and rejects every other one. Some user names get a reply that must not count.
    radiusServer.on("message", (packet, sender) => {
        const request = radius.decode({ packet, secret });
        const username = String(request.attributes["User-Name"]);
        requests.push(username);
        if (username === "silent") {
            return;
        }
        const code = request.attributes["User-Password"] === password ? "Access-Accept" : "Access-Reject";
        const reply = (replySecret: string, identifier = request.identifier) =>
            radius.encode_response({ packet: { ...request, identifier }, code, secret: replySecret });
        const send = (datagram: Buffer) => radiusServer.send(datagram, sender.port, sender.address);
        if (username === "forged") {
            send(reply(wrongSecret));
        } else if (username === "forged-first") {
            send(reply(wrongSecret));
            send(reply(secret));
        } else if (username === "other-identifier") {
            send(reply(secret, (request.identifier + 1) % 256));
        } else if (username === "padded") {
            // Octets after the length of the packet are padding.
            send(Buffer.concat([reply(secret), Buffer.alloc(4)]));
        } else {
            send(reply(secret));
        }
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
    const check = async (username: string, radiusPassword: string, radiusSecret: string) => {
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
                    timeout: 2,
                    notificationIDList,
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
        msg: `RADIUS Access-Reject from 127.0.0.1:${port}`,
    });
    const timedOut = {
        status: 0,
        msg: `RADIUS authentication failed for 127.0.0.1:${port}: RADIUS request timeout after 2 attempts`,
    };
    const unverified = {
        status: 0,
        msg: `${timedOut.msg}: a reply came that did not match the request or the shared secret`,
    };
    expect(await check("mismatched", password, wrongSecret)).toEqual(unverified);
    expect(await check("silent", password, secret)).toEqual(timedOut);
    expect(await check("forged", password, secret)).toEqual(unverified);
    expect(await check("forged-first", password, secret)).toEqual({ status: 1, msg: "Access-Accept" });
    expect(await check("other-identifier", password, secret)).toEqual(unverified);
    expect(await check("padded", password, secret)).toEqual({ status: 1, msg: "Access-Accept" });
    expect(requests).toEqual([
        "accepted",
        "rejected",
        "mismatched",
        "mismatched",
        "silent",
        "silent",
        "forged",
        "forged",
        "forged-first",
        "other-identifier",
        "other-identifier",
        "padded",
    ]);

    // The first beat of a monitor notifies only when it is down.
    await until(() => notifications.length === 5, "the five notifications did not arrive");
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
        for (const hidden of [secret, wrongSecret, password, wrongPassword]) {
            expect(text.includes(hidden), `${hidden} in the ${place}`).toBeFalse();
        }
    }
});
