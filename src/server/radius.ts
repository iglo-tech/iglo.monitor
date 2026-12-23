// @ts-nocheck

import { createHash, timingSafeEqual } from "node:crypto";
import dgram from "dgram";
import { lookup } from "node:dns/promises";
import radiusProtocol from "radius";
import dictionary from "radius/dictionaries/dictionary.rfc2865" with { type: "text" };
import { RADIUS_ATTRS } from "@/server/radius-attrs";

// The library reads its dictionaries from disk, where a compiled binary does not have them.
radiusProtocol.load_dictionaries = () => {};
radiusProtocol._load_dictionary(dictionary);

/** Whether the attributes of a packet fill its declared length exactly, each with a possible length of its own. */
function attributesFit(packet, length) {
    let offset = 20;
    while (offset + 2 <= length && packet[offset + 1] >= 2) {
        offset += packet[offset + 1];
    }
    return offset === length;
}

/**
 * Whether `reply` is a well-formed answer to `request`, signed with the shared secret (RFC 2865, sections 3 and 5).
 * The library checks neither the lengths nor, on decoding, the signature. Its `verify_response` compares the
 * digests as text, which takes different bytes for equal.
 */
function isReplyTo(reply, request, secret) {
    if (reply.length < 20 || reply[1] !== request[1]) {
        return false;
    }
    const length = reply.readUInt16BE(2);
    if (length < 20 || length > 4096 || length > reply.length || !attributesFit(reply, length)) {
        return false;
    }
    const expected = createHash("md5")
        .update(reply.subarray(0, 4))
        .update(request.subarray(4, 20))
        .update(reply.subarray(20, length))
        .update(secret)
        .digest();
    return timingSafeEqual(expected, reply.subarray(4, 20));
}

/**
 * Send a RADIUS Access-Request and wait for a response.
 * @param {object} options Request options
 * @param {string} options.host RADIUS server hostname
 * @param {number} options.port RADIUS server port
 * @param {number} options.timeout Request timeout in milliseconds
 * @param {number} options.retries Number of retry attempts
 * @param {string} options.secret RADIUS shared secret
 * @param {Array<[string, string]>} options.attributes Attribute name/value pairs
 * @returns {Promise<object>} RADIUS response
 */
async function radiusAccessRequest({ host, port, timeout, retries, secret, attributes }) {
    const packet = {
        code: "Access-Request",
        secret,
        attributes: Object.fromEntries(attributes),
    };

    // The library encodes a longer password into a field that the standard does not allow.
    if (Buffer.byteLength(packet.attributes[RADIUS_ATTRS.USER_PASSWORD] ?? "") > 128) {
        throw new Error("The password is longer than 128 bytes, the limit of RADIUS");
    }

    let encodedPacket;
    try {
        encodedPacket = radiusProtocol.encode(packet);
    } catch (error) {
        throw new Error(`RADIUS packet encoding failed: ${error.message}`, { cause: error });
    }

    const addresses = await lookup(host, { all: true });
    const server = addresses.find(({ family }) => family === 4) ?? addresses[0];

    return new Promise((resolve, reject) => {
        const socket = dgram.createSocket(server.family === 6 ? "udp6" : "udp4");
        let attempts = 0;
        let responseReceived = false;
        let timeoutHandle;
        let socketClosed = false;
        let unverifiedReply = false;

        const cleanup = () => {
            if (timeoutHandle) {
                clearTimeout(timeoutHandle);
                timeoutHandle = null;
            }
            if (!socketClosed) {
                socketClosed = true;
                try {
                    socket.close();
                } catch {
                    // Ignore errors during cleanup
                }
            }
        };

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

                timeoutHandle = setTimeout(() => {
                    if (responseReceived || socketClosed) {
                        return;
                    }

                    if (attempts < retries + 1) {
                        sendRequest();
                    } else {
                        cleanup();
                        const reason = unverifiedReply
                            ? ": a reply came that did not match the request or the shared secret"
                            : "";
                        reject(new Error(`RADIUS request timeout after ${attempts} attempts${reason}`));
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

            let response;
            try {
                response = radiusProtocol.decode({ packet: msg, secret });
            } catch (error) {
                return reject(new Error(`RADIUS response decoding failed: ${error.message}`));
            }

            if (response.code === "Access-Accept") {
                resolve({ code: "Access-Accept", ...response });
            } else {
                const error = new Error(response.code);
                error.response = { code: response.code };
                reject(error);
            }
        });

        socket.on("error", (err) => {
            if (!responseReceived && !socketClosed) {
                responseReceived = true;
                cleanup();
                reject(new Error(`RADIUS socket error: ${err.message}`));
            }
        });

        // A connected socket takes datagrams only from the address and port that were asked.
        socket.connect(port, server.address, (err) => {
            if (err) {
                cleanup();
                return reject(new Error(`Failed to send RADIUS request: ${err.message}`));
            }
            sendRequest();
        });
    });
}

/**
 * Query radius server
 * @param {string} hostname Hostname of radius server
 * @param {string} username Username to use
 * @param {string} password Password to use
 * @param {string} calledStationId ID of called station
 * @param {string} callingStationId ID of calling station
 * @param {string} secret Secret to use
 * @param {number} port Port to contact radius server on
 * @param {number} timeout Timeout for connection to use
 * @returns {Promise<any>} Response from server
 */
export function radius(
    hostname,
    username,
    password,
    calledStationId,
    callingStationId,
    secret,
    port = 1812,
    timeout = 2500
) {
    return radiusAccessRequest({
        host: hostname,
        port,
        timeout,
        retries: 1,
        secret,
        attributes: [
            [RADIUS_ATTRS.USER_NAME, username],
            [RADIUS_ATTRS.USER_PASSWORD, password],
            [RADIUS_ATTRS.CALLING_STATION_ID, callingStationId],
            [RADIUS_ATTRS.CALLED_STATION_ID, calledStationId],
            [RADIUS_ATTRS.NAS_IDENTIFIER, "iglo.monitor"],
        ],
    }).catch((error) => {
        if (error.response?.code) {
            const reason =
                error.response.code === "Access-Challenge"
                    ? ": the server asks for more than a password, which the monitor cannot answer"
                    : "";
            const radiusError = new Error(`RADIUS ${error.response.code} from ${hostname}:${port}${reason}`);
            radiusError.response = error.response;
            radiusError.originalError = error;
            throw radiusError;
        }

        const enhancedError = new Error(`RADIUS authentication failed for ${hostname}:${port}: ${error.message}`);
        enhancedError.originalError = error;
        enhancedError.stack = error.stack || enhancedError.stack;
        throw enhancedError;
    });
}
