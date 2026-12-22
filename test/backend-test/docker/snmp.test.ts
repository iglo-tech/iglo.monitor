import { describe, test, expect } from "bun:test";
import { GenericContainer } from "testcontainers";
import { SNMPMonitorType } from "@/server/monitor-types/snmp";
import { UP } from "@/constants";
import { createRequire } from "node:module";

interface SessionOptions {
    securityLevel: number;
    timeout: number;
}

const snmp: {
    createSession: (...args: unknown[]) => object;
    createV3Session: (host: string, user: object, options: SessionOptions) => object;
    SecurityLevel: { noAuthNoPriv: number };
} = createRequire(import.meta.url)("net-snmp");

describe("SNMPMonitorType", () => {
    test.skipIf(!!process.env.CI && (process.platform !== "linux" || process.arch !== "x64"))(
        "check() sets heartbeat to UP when SNMP agent responds",
        async () => {
            const container = await new GenericContainer("polinux/snmpd").withExposedPorts("161/udp").start();

            try {
                // Get the mapped UDP port
                const hostPort = container.getMappedPort("161/udp");
                const hostIp = container.getHost();

                // UDP service small wait to ensure snmpd is ready inside container
                await new Promise((r) => setTimeout(r, 2000));

                const monitor = {
                    type: "snmp",
                    hostname: hostIp,
                    port: hostPort,
                    snmpVersion: "2c",
                    radiusPassword: "public",
                    snmpOid: "1.3.6.1.2.1.1.1.0",
                    timeout: 5,
                    maxretries: 1,
                    jsonPath: "$",
                    jsonPathOperator: "!=",
                    expectedValue: "",
                };

                const snmpMonitor = new SNMPMonitorType();
                const heartbeat: { status?: number; msg?: string } = {};

                await snmpMonitor.check(monitor, heartbeat, {});

                expect(heartbeat.status).toBe(UP);
                expect(heartbeat.msg).toMatch(/JSON query passes/);
            } finally {
                await container.stop();
            }
        },
        30_000
    );

    test.skipIf(!!process.env.CI && (process.platform !== "linux" || process.arch !== "x64"))(
        "check() throws when SNMP agent does not respond",
        async () => {
            const monitor = {
                type: "snmp",
                hostname: "127.0.0.1",
                port: 65530, // Assuming no SNMP agent is running here
                snmpVersion: "2c",
                radiusPassword: "public",
                snmpOid: "1.3.6.1.2.1.1.1.0",
                timeout: 1,
                maxretries: 1,
            };

            const snmpMonitor = new SNMPMonitorType();
            const heartbeat: { status?: number; msg?: string } = {};

            await expect(snmpMonitor.check(monitor, heartbeat, {})).rejects.toThrow(/timed? ?out|timeout/i);
        }
    );

    test("check() uses SNMPv3 noAuthNoPriv session when version is 3", async () => {
        const originalCreateV3Session = snmp.createV3Session;
        const originalCreateSession = snmp.createSession;

        let createV3Called = false;
        let createSessionCalled = false;
        const sessionOptions: SessionOptions[] = [];

        // Stub createV3Session
        snmp.createV3Session = function (_host, _username, options) {
            createV3Called = true;
            sessionOptions.push(options);

            return {
                on: () => {},
                close: () => {},
                // Stop execution after session creation to avoid real network I/O.
                get: (_oids: string[], cb: (error: Error) => void) => cb(new Error("stop test here")),
            };
        };

        // Stub createSession
        snmp.createSession = function () {
            createSessionCalled = true;
            return {};
        };

        const monitor = {
            type: "snmp",
            hostname: "127.0.0.1",
            port: 161,
            timeout: 5,
            maxretries: 1,
            snmpVersion: "3",
            snmp_v3_username: "testuser",
            snmpOid: "1.3.6.1.2.1.1.1.0",
        };

        const snmpMonitor = new SNMPMonitorType();
        const heartbeat: { status?: number; msg?: string } = {};

        await expect(snmpMonitor.check(monitor, heartbeat, {})).rejects.toThrow(/stop test here/);

        // Assertions
        expect(createV3Called).toBe(true);
        expect(createSessionCalled).toBe(false);
        expect(sessionOptions).toMatchObject([{ securityLevel: snmp.SecurityLevel.noAuthNoPriv, timeout: 2500 }]);

        // Restore originals
        snmp.createV3Session = originalCreateV3Session;
        snmp.createSession = originalCreateSession;
    });
});
