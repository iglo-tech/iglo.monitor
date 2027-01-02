import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { until } from "@/../test/integration-test/contracts/harness";
import {
    checkCertificate,
    checkCertificateHostname,
    getDaysRemaining,
    inspectRemoteCertificate,
    rootCertificatesFingerprints,
} from "@/server/tls-cert";
import type { PeerCertificateLink } from "@/server/tls-cert";

const fixtures = path.join(import.meta.dirname, "../integration-test/contracts/fixtures");
const stubCert = fs.readFileSync(path.join(fixtures, "address.crt"), "utf8");
const stubKey = fs.readFileSync(path.join(fixtures, "address.key"), "utf8");

/** The first TLS record of a connection. Its header ends with the length of the rest. */
const isCompleteRecord = (bytes: Buffer) => bytes.length >= 5 && bytes.length >= 5 + bytes.readUInt16BE(3);

interface SyntheticCert {
    subject: { CN: string };
    issuer: { CN: string };
    valid_from: string;
    valid_to: string;
    fingerprint: string;
    fingerprint256: string;
    subjectaltname?: string;
    issuerCertificate?: SyntheticCert | null;
}

const fakeSocket = (cert: PeerCertificateLink, authorized = false) => ({
    authorized,
    getPeerCertificate: () => cert,
});

const makeCert = (overrides: Partial<SyntheticCert> = {}): SyntheticCert => ({
    subject: { CN: "example.test" },
    issuer: { CN: "example.test" },
    valid_from: "Jan  1 00:00:00 2020 GMT",
    valid_to: "Jan  1 00:00:00 2099 GMT",
    fingerprint: "AA:BB:CC:00",
    fingerprint256: "AA:BB:CC:00:256",
    ...overrides,
});

describe("getDaysRemaining", () => {
    test("returns positive rounded days for a future expiry and negative for a past expiry", () => {
        const now = new Date();
        const day = 86_400_000;
        expect(getDaysRemaining(now, new Date(now.getTime() + 10 * day))).toBe(10);
        expect(getDaysRemaining(now, new Date(now.getTime() + 1.6 * day))).toBe(2);
        expect(getDaysRemaining(now, new Date(now.getTime() + 1.4 * day))).toBe(1);
        expect(getDaysRemaining(now, new Date(now.getTime() - 5 * day))).toBe(-5);
    });
});

describe("checkCertificate", () => {
    test("returns null when no socket is provided", () => {
        expect(Effect.runSync(checkCertificate(null))).toBeNull();
        expect(Effect.runSync(checkCertificate(undefined))).toBeNull();
    });

    test("returns the raw empty object when the peer certificate has no validity dates", () => {
        const result = Effect.runSync(checkCertificate(fakeSocket({}, false)));
        expect(result).toEqual({ valid: false, certInfo: {} });
    });

    test("marks a self-signed certificate with a self-referential issuer and breaks the cycle", () => {
        const self = makeCert({
            subjectaltname: "DNS:example.test, DNS:www.example.test, IP Address:127.0.0.1",
        });
        self.issuerCertificate = self;

        const result = Effect.runSync(checkCertificate(fakeSocket(self, true)));
        expect(result).not.toBeNull();
        expect(result?.valid).toBe(true);
        expect(result?.certInfo).toMatchObject({
            certType: "self-signed",
            validFor: ["example.test", "www.example.test", "127.0.0.1"],
            issuerCertificate: null,
        });
        expect(result?.certInfo.validTo).toBeInstanceOf(Date);
        expect(typeof result?.certInfo.daysRemaining).toBe("number");
        expect(() => JSON.stringify(result)).not.toThrow();
    });

    test("marks a single certificate with null issuerCertificate as self-signed", () => {
        const self = makeCert({ issuerCertificate: null });
        const result = Effect.runSync(checkCertificate(fakeSocket(self, false)));
        expect(result).toMatchObject({
            valid: false,
            certInfo: {
                certType: "self-signed",
                validFor: undefined,
                issuerCertificate: null,
            },
        });
    });

    test("classifies server, intermediate CA, and root CA along a chain and breaks the root cycle", () => {
        const root = makeCert({
            subject: { CN: "Root CA" },
            issuer: { CN: "Root CA" },
            fingerprint: "FF:03",
            fingerprint256: "FF:03:256",
        });
        root.issuerCertificate = root;

        const intermediate = makeCert({
            subject: { CN: "Intermediate CA" },
            issuer: { CN: "Root CA" },
            fingerprint: "FF:02",
            fingerprint256: "FF:02:256",
            issuerCertificate: root,
        });

        const leaf = makeCert({
            subject: { CN: "leaf.test" },
            issuer: { CN: "Intermediate CA" },
            fingerprint: "FF:01",
            fingerprint256: "FF:01:256",
            subjectaltname: "DNS:leaf.test",
            issuerCertificate: intermediate,
        });

        const result = Effect.runSync(checkCertificate(fakeSocket(leaf, true)));
        expect(result).toMatchObject({
            valid: true,
            certInfo: {
                certType: "server",
                validFor: ["leaf.test"],
                issuerCertificate: {
                    certType: "intermediate CA",
                    validFor: undefined,
                    issuerCertificate: {
                        certType: "root CA",
                        issuerCertificate: null,
                    },
                },
            },
        });
        expect(() => JSON.stringify(result)).not.toThrow();
    });

    test("fails when a certificate chain exceeds 500 links", () => {
        const leaf = makeCert({ fingerprint: "LOOP:0" });
        let current = leaf;
        for (let index = 1; index <= 502; index++) {
            const next = makeCert({ fingerprint: `LOOP:${index}` });
            current.issuerCertificate = next;
            current = next;
        }
        const error = Effect.runSync(Effect.flip(checkCertificate(fakeSocket(leaf, false))));
        expect(error._tag).toBe("CertificateChainError");
        expect(error.message).toBe("Dead loop occurred in parseCertificateInfo");
    });
});

describe("checkCertificateHostname", () => {
    test("matches hostnames against string and Buffer certificates and defaults to true on empty inputs", () => {
        expect(checkCertificateHostname(stubCert, "localhost")).toBe(true);
        expect(checkCertificateHostname(Buffer.from(stubCert), "localhost")).toBe(true);
        expect(checkCertificateHostname(stubCert, "other.invalid")).toBe(false);
        expect(checkCertificateHostname("", "localhost")).toBe(true);
        expect(checkCertificateHostname(stubCert, "")).toBe(true);
        expect(checkCertificateHostname(null, "localhost")).toBe(true);
    });
});

describe("rootCertificatesFingerprints", () => {
    test("returns uppercase colon-separated SHA-256 fingerprints including the ISRG cross-signed roots", () => {
        const fingerprints = rootCertificatesFingerprints();
        expect(fingerprints).toBeInstanceOf(Set);
        expect(fingerprints.size).toBeGreaterThanOrEqual(2);
        for (const fingerprint of fingerprints) {
            expect(fingerprint).toMatch(/^([\dA-F]{2}:){31}[\dA-F]{2}$/);
        }
        expect(
            fingerprints.has(
                "6D:99:FB:26:5E:B1:C5:B3:74:47:65:FC:BC:64:8F:3C:D8:E1:BF:FA:FD:C4:C2:F9:9B:9D:47:CF:7F:F1:C2:4F"
            )
        ).toBe(true);
        expect(
            fingerprints.has(
                "8B:05:B6:8C:C6:59:E5:ED:0F:CB:38:F2:C9:42:FB:FD:20:0E:6F:2F:F9:F8:5D:63:C6:99:4E:F5:E0:B0:27:01"
            )
        ).toBe(true);

        const firstRoot = tls.rootCertificates[0];
        if (firstRoot) {
            const lines = firstRoot.split("\n");
            lines.shift();
            lines.pop();
            const expected = crypto
                .createHash("sha256")
                .update(Buffer.from(lines.join(""), "base64"))
                .digest("hex")
                .toUpperCase()
                .replaceAll(/(.{2})(?!$)/g, "$1:");
            expect(fingerprints.has(expected)).toBe(true);
        }
    });
});

describe("inspectRemoteCertificate", () => {
    let tlsServer: tls.Server;
    let tlsPort = 0;

    beforeAll(async () => {
        tlsServer = tls.createServer({ cert: stubCert, key: stubKey }, (socket) => {
            socket.on("error", () => socket.destroy());
        });
        await new Promise<void>((resolve) => {
            tlsServer.listen(0, "127.0.0.1", resolve);
        });
        const address = tlsServer.address();
        tlsPort = typeof address === "object" && address !== null ? address.port : 0;
    });

    afterAll(() => {
        tlsServer?.close();
    });

    test("returns null for an empty hostname and destroys any provided tunnel", async () => {
        const tunnel = new net.Socket();
        expect(await Effect.runPromise(inspectRemoteCertificate("", tlsPort, 1000, tunnel))).toBeNull();
        expect(tunnel.destroyed).toBe(true);
    });

    test("inspects a live TLS server directly and through an existing TCP tunnel", async () => {
        const direct = await Effect.runPromise(inspectRemoteCertificate("localhost", tlsPort, 2000));
        expect(direct).toMatchObject({
            valid: false,
            certInfo: {
                subject: { CN: "address-stub.test" },
                certType: "self-signed",
                issuerCertificate: null,
            },
        });

        const tunnel = await new Promise<net.Socket>((resolve, reject) => {
            const socket = net.connect({ host: "127.0.0.1", port: tlsPort }, () => resolve(socket));
            socket.once("error", reject);
        });
        const tunneled = await Effect.runPromise(inspectRemoteCertificate("localhost", tlsPort, 2000, tunnel));
        expect(tunneled).toMatchObject({
            valid: false,
            certInfo: {
                subject: { CN: "address-stub.test" },
                certType: "self-signed",
            },
        });
        await until(() => tunnel.destroyed || tunnel.closed, "the tunnel stays open");
    });

    test("returns null on connection error", async () => {
        const closed = net.createServer();
        await new Promise<void>((resolve) => {
            closed.listen(0, "127.0.0.1", resolve);
        });
        const address = closed.address();
        const unusedPort = typeof address === "object" && address !== null ? address.port : 0;
        closed.close();

        expect(await Effect.runPromise(inspectRemoteCertificate("127.0.0.1", unusedPort, 2000))).toBeNull();
    });

    test("returns null and closes the connection when the peer never completes the TLS handshake", async () => {
        let opened = 0;
        let closed = 0;
        const silent = net.createServer((socket) => {
            opened++;
            socket.on("error", () => socket.destroy());
            socket.on("end", () => socket.destroy());
            socket.on("close", () => closed++);
            socket.resume();
        });
        await new Promise<void>((resolve) => {
            silent.listen(0, "127.0.0.1", resolve);
        });
        const address = silent.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        try {
            expect(await Effect.runPromise(inspectRemoteCertificate("127.0.0.1", port, 250))).toBeNull();
            await until(() => opened === 1 && closed === 1, "the silent connection stays open");
        } finally {
            silent.close();
        }
    });

    test("destroys the socket promptly when interrupted mid-handshake", async () => {
        let opened = 0;
        let closed = 0;
        let interrupt: (() => void) | undefined;
        const silent = net.createServer((socket) => {
            opened++;
            socket.on("error", () => socket.destroy());
            socket.on("end", () => socket.destroy());
            socket.on("close", () => closed++);
            socket.resume();
            interrupt?.();
        });
        await new Promise<void>((resolve) => {
            silent.listen(0, "127.0.0.1", resolve);
        });
        const address = silent.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        try {
            const fiber = Effect.runFork(inspectRemoteCertificate("127.0.0.1", port, 5000));
            interrupt = () => fiber.interruptUnsafe();
            const exit = await Effect.runPromise(Fiber.await(fiber));
            expect(Exit.isSuccess(exit)).toBe(false);
            await until(() => opened === 1 && closed === 1, "the interrupted connection stays open");
        } finally {
            silent.close();
        }
    });

    test("sends SNI for DNS hostnames and omits SNI for IP addresses", async () => {
        const greetings: Array<string> = [];
        const sniffer = net.createServer((socket) => {
            let received = Buffer.alloc(0);
            socket.on("error", () => socket.destroy());
            socket.on("data", (chunk: Buffer) => {
                received = Buffer.concat([received, chunk]);
                if (isCompleteRecord(received)) {
                    greetings.push(received.toString("latin1"));
                    socket.destroy();
                }
            });
        });
        await new Promise<void>((resolve) => {
            sniffer.listen(0, "127.0.0.1", resolve);
        });
        const address = sniffer.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        try {
            for (const [host, expected] of [
                ["localhost", true],
                ["127.0.0.1", false],
            ] as const) {
                greetings.length = 0;
                expect(await Effect.runPromise(inspectRemoteCertificate(host, port, 1000))).toBeNull();
                expect(greetings).toHaveLength(1);
                expect(greetings[0]?.includes(host)).toBe(expected);
            }
        } finally {
            sniffer.close();
        }
    });
});
