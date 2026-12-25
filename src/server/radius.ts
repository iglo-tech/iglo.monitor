import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import dgram from "node:dgram";
import { lookup } from "node:dns/promises";
import radiusProtocol from "radius";
import dictionary from "radius/dictionaries/dictionary.rfc2865" with { type: "text" };
import { RADIUS_ATTRS } from "@/server/radius-attrs";

// The library reads its dictionaries from disk, where a compiled binary does not have them.
radiusProtocol.load_dictionaries = () => {};
radiusProtocol._load_dictionary(dictionary);
// Defined by RFC 2869. FreeRADIUS drops a request without it since the "BlastRADIUS" fix.
radiusProtocol._load_dictionary("ATTRIBUTE Message-Authenticator 80 octets");

const MESSAGE_AUTHENTICATOR = 80;

/** The codes that answer an Access-Request (RFC 2865, section 4). */
const REPLY_CODES = new Map([
    [2, "Access-Accept"],
    [3, "Access-Reject"],
    [11, "Access-Challenge"],
]);

/**
 * Where the value of each attribute lies, or `undefined` if the attributes do not fill the declared length of the
 * packet exactly, each with a possible length of its own.
 */
function attributesOf(packet: Buffer, length: number) {
    const attributes: Array<{ type: number | undefined; start: number; end: number }> = [];
    let offset = 20;
    while (offset + 2 <= length && (packet[offset + 1] ?? 0) >= 2) {
        const end = offset + (packet[offset + 1] ?? 0);
        attributes.push({ type: packet[offset], start: offset + 2, end });
        offset = end;
    }
    return offset === length ? attributes : undefined;
}

/**
 * Whether `reply` is a well-formed answer to `request`, signed with the shared secret (RFC 2865, sections 3 and 5),
 * including its Message-Authenticator if it has one (RFC 2869, section 5.14). A reply without that attribute is
 * accepted, for older servers: require the attribute on the server.
 * The library checks neither the lengths nor, on decoding, the signatures. Its `verify_response` compares the
 * digests as text, which takes different bytes for equal.
 */
function isReplyTo(reply: Buffer, request: Buffer, secret: string) {
    if (reply.length < 20 || reply[1] !== request[1]) {
        return false;
    }
    const length = reply.readUInt16BE(2);
    if (length < 20 || length > 4096 || length > reply.length) {
        return false;
    }
    const attributes = attributesOf(reply, length);
    if (!attributes) {
        return false;
    }
    // Both signatures are made over the reply with the authenticator of the request in place of its own.
    const signed = Buffer.from(reply.subarray(0, length));
    request.copy(signed, 4, 4, 20);
    const expected = createHash("md5").update(signed).update(secret).digest();
    if (!timingSafeEqual(expected, reply.subarray(4, 20))) {
        return false;
    }

    const authenticators = attributes.filter(({ type }) => type === MESSAGE_AUTHENTICATOR);
    const [authenticator] = authenticators;
    if (!authenticator) {
        return true;
    }
    if (authenticators.length > 1 || authenticator.end - authenticator.start !== 16) {
        return false;
    }
    signed.fill(0, authenticator.start, authenticator.end);
    return timingSafeEqual(
        createHmac("md5", secret).update(signed).digest(),
        reply.subarray(authenticator.start, authenticator.end)
    );
}

type AccessRequest = {
    host: string;
    port: number;
    timeout: number;
    retries: number;
    secret: string | undefined;
    attributes: Array<[string, string | null | undefined]>;
    /** Gives up the request and closes its socket. */
    signal?: AbortSignal | undefined;
};

/** Send a RADIUS Access-Request and wait for the code of a verified reply to it. */
async function radiusAccessRequest({ host, port, timeout, retries, secret, attributes, signal }: AccessRequest) {
    // In the words of the library, which would refuse it too.
    if (secret === undefined) {
        throw new Error("encode: must provide RADIUS shared secret");
    }

    const packet = {
        code: "Access-Request",
        secret,
        // An attribute without a value is left out.
        attributes: Object.fromEntries(
            attributes.filter((attribute): attribute is [string, string] => typeof attribute[1] === "string")
        ),
        add_message_authenticator: true,
    };

    // RFC 2865, section 5.2, wants at least one block, and the library sends none for an empty password. A null
    // pads to the same block.
    if (packet.attributes[RADIUS_ATTRS.USER_PASSWORD] === "") {
        packet.attributes[RADIUS_ATTRS.USER_PASSWORD] = "\0";
    }

    // The library encodes a longer password into a field that the standard does not allow.
    if (Buffer.byteLength(packet.attributes[RADIUS_ATTRS.USER_PASSWORD] ?? "") > 128) {
        throw new Error("The password is longer than 128 bytes, the limit of RADIUS");
    }

    const encodedPacket = radiusProtocol.encode(packet);

    const addresses = await lookup(host, { all: true });
    // The lookup cannot be ended, so it may answer after the request was given up.
    signal?.throwIfAborted();
    const server = addresses.find(({ family }) => family === 4) ?? addresses[0];
    if (!server) {
        throw new Error(`No address found for ${host}`);
    }

    return new Promise<string>((resolve, reject) => {
        const socket = dgram.createSocket(server.family === 6 ? "udp6" : "udp4");
        let attempts = 0;
        let responseReceived = false;
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        let socketClosed = false;
        let unverifiedReply = false;

        const cleanup = () => {
            clearTimeout(timeoutHandle);
            if (!socketClosed) {
                socketClosed = true;
                try {
                    socket.close();
                } catch {
                    // Ignore errors during cleanup
                }
            }
        };

        signal?.addEventListener(
            "abort",
            () => {
                cleanup();
                reject(new Error("The request was given up"));
            },
            { once: true }
        );

        const sendRequest = () => {
            if (responseReceived || socketClosed) {
                return;
            }

            attempts++;

            socket.send(encodedPacket, (err) => {
                if (err) {
                    cleanup();
                    return reject(new Error(`Failed to send RADIUS request: ${err.message}`));
                }

                // The request can be given up before the datagram is sent: no timer must outlive it.
                if (responseReceived || socketClosed) {
                    return;
                }

                timeoutHandle = setTimeout(() => {
                    if (responseReceived || socketClosed) {
                        return;
                    }

                    if (attempts < retries + 1) {
                        sendRequest();
                    } else {
                        cleanup();
                        // A server that requires Message-Authenticator says nothing to a wrong secret.
                        reject(
                            new Error(
                                unverifiedReply
                                    ? `Check the RADIUS secret: a reply came that did not match the request or the shared secret (${attempts} attempts)`
                                    : `RADIUS request timeout after ${attempts} attempts. Check that the server is reachable, that this host is registered as its client and that the shared secret is right`
                            )
                        );
                    }
                }, timeout);
            });
        };

        socket.on("message", (msg) => {
            if (responseReceived || socketClosed) {
                return;
            }

            // Anyone can send a datagram to this port, so keep waiting for the server's reply.
            if (!isReplyTo(msg, encodedPacket, secret)) {
                unverifiedReply = true;
                return;
            }

            responseReceived = true;
            cleanup();

            // Only the code counts, and the library cannot split every attribute that a server may send.
            const code = msg.readUInt8(0);
            resolve(REPLY_CODES.get(code) ?? `code ${code}`);
        });

        socket.on("error", (err) => {
            if (!responseReceived && !socketClosed) {
                responseReceived = true;
                cleanup();
                const hint =
                    "code" in err && err.code === "ECONNREFUSED"
                        ? ": nothing answers on that port, check the server and the port"
                        : "";
                reject(new Error(`RADIUS socket error: ${err.message}${hint}`));
            }
        });

        // A connected socket takes datagrams only from the address and port that were asked.
        socket.connect(port, server.address, (err?: Error) => {
            if (err) {
                cleanup();
                return reject(new Error(`Failed to send RADIUS request: ${err.message}`));
            }
            sendRequest();
        });
    });
}

/**
 * Ask a RADIUS server whether it accepts a user.
 * @param timeout Time to wait for each of the two attempts, in milliseconds
 * @returns The Access-Accept of the server
 * @throws {Error} For any other answer, and without an answer
 */
export function radius(
    hostname: string,
    username: string | null | undefined,
    password: string | null | undefined,
    calledStationId: string | null | undefined,
    callingStationId: string | null | undefined,
    secret: string | undefined,
    port = 1812,
    timeout = 2500,
    signal?: AbortSignal
) {
    return radiusAccessRequest({
        host: hostname,
        port,
        timeout,
        retries: 1,
        secret,
        signal,
        attributes: [
            [RADIUS_ATTRS.USER_NAME, username],
            [RADIUS_ATTRS.USER_PASSWORD, password],
            [RADIUS_ATTRS.CALLING_STATION_ID, callingStationId],
            [RADIUS_ATTRS.CALLED_STATION_ID, calledStationId],
            [RADIUS_ATTRS.NAS_IDENTIFIER, "iglo.monitor"],
        ],
    })
        .catch((error: Error) => {
            const enhancedError = new Error(`RADIUS authentication failed for ${hostname}:${port}: ${error.message}`, {
                cause: error,
            });
            enhancedError.stack = error.stack || enhancedError.stack;
            throw enhancedError;
        })
        .then((code) => {
            if (code !== "Access-Accept") {
                let reason = "";
                if (code === "Access-Reject") {
                    reason = ": check the username and password";
                } else if (code === "Access-Challenge") {
                    reason = ": the server asks for more than a password, which the monitor cannot answer";
                }
                throw new Error(`RADIUS ${code} from ${hostname}:${port}${reason}`);
            }
            return { code };
        });
}
