import { describe, test, expect } from "bun:test";
import { GenericContainer } from "testcontainers";
import { SNMPMonitorType } from "@/server/monitor-types/snmp";
import { UP } from "@/constants";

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
});
