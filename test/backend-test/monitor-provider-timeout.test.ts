// @ts-nocheck

import { afterEach, beforeAll, describe, expect, jest, test } from "bun:test";
import grpc from "@grpc/grpc-js";
import protoLoader from "@grpc/proto-loader";
import dgram from "node:dgram";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import snmp from "net-snmp";
import { GrpcKeywordMonitorType } from "@/server/monitor-types/grpc";
import { MongodbMonitorType } from "@/server/monitor-types/mongodb";
import { MqttMonitorType } from "@/server/monitor-types/mqtt";
import { MysqlMonitorType } from "@/server/monitor-types/mysql";
import { PostgresMonitorType } from "@/server/monitor-types/postgres";
import { RedisMonitorType } from "@/server/monitor-types/redis";
import { SMTPMonitorType } from "@/server/monitor-types/smtp";
import { SNMPMonitorType } from "@/server/monitor-types/snmp";
import { runCommand } from "@/server/process-helper";

let Monitor;

beforeAll(async () => {
    await import("@/server/sqlite-store");
    Monitor = (await import("@/server/model/monitor")).default;
});

const testProto = `
syntax = "proto3";
package test;
service TestService { rpc Echo (EchoRequest) returns (EchoResponse); }
message EchoRequest { string message = 1; }
message EchoResponse { string message = 1; }
`;

function deferred() {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

async function settleWithin(promise, timeoutMs) {
    let timer;
    try {
        return await Promise.race([
            promise.then(() => true),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve(false), timeoutMs);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

async function createHangingGrpcServer() {
    const protoPath = path.join(os.tmpdir(), `iglo-monitor-timeout-${process.pid}-${Date.now()}.proto`);
    fs.writeFileSync(protoPath, testProto);
    const packageDefinition = protoLoader.loadSync(protoPath);
    const descriptor = grpc.loadPackageDefinition(packageDefinition);
    const requestArrived = deferred();
    const requestCanceled = deferred();
    const server = new grpc.Server();
    server.addService(descriptor.test.TestService.service, {
        Echo(call) {
            requestArrived.resolve();
            call.on("cancelled", requestCanceled.resolve);
        },
    });
    const port = await new Promise((resolve, reject) => {
        server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, assignedPort) =>
            error ? reject(error) : resolve(assignedPort)
        );
    });
    server.start();
    fs.rmSync(protoPath, { force: true });
    return { port, requestArrived, requestCanceled, server };
}

async function createHangingTcpServer() {
    const requestArrived = deferred();
    const socketClosed = deferred();
    const sockets = new Set();
    const server = net.createServer((socket) => {
        sockets.add(socket);
        // A socket that nobody reads does not notice that the client has closed it.
        socket.resume();
        requestArrived.resolve();
        socket.on("close", () => {
            sockets.delete(socket);
            socketClosed.resolve();
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
        port: server.address().port,
        requestArrived,
        socketClosed,
        sockets,
        async close() {
            for (const socket of sockets) {
                socket.destroy();
            }
            await new Promise((resolve) => server.close(resolve));
        },
    };
}

async function createHangingUdpServer() {
    const requestArrived = deferred();
    const server = dgram.createSocket("udp4");
    let requests = 0;
    server.on("message", () => {
        requests++;
        requestArrived.resolve();
    });
    await new Promise((resolve) => server.bind(0, "127.0.0.1", resolve));
    return {
        port: server.address().port,
        requestArrived,
        get requests() {
            return requests;
        },
        close: () => new Promise((resolve) => server.close(resolve)),
    };
}

function snmpMonitor(overrides = {}) {
    return {
        hostname: "127.0.0.1",
        snmpVersion: "2c",
        radiusPassword: "public",
        snmpOid: "1.3.6.1.2.1.1.1.0",
        timeout: 0.1,
        maxretries: 100,
        jsonPath: "$",
        jsonPathOperator: "!=",
        expectedValue: "",
        ...overrides,
    };
}

async function captureRealSnmpSession(run) {
    const originalCreateSession = snmp.createSession;
    const created = deferred();
    let capture;
    snmp.createSession = (...args) => {
        const session = originalCreateSession(...args);
        const socketClosed = deferred();
        const requestRegistered = deferred();
        const originalCancelRequests = session.cancelRequests.bind(session);
        const originalClose = session.close.bind(session);
        const originalRegisterRequest = session.registerRequest.bind(session);
        capture = {
            session,
            options: args[2],
            socketClosed,
            requestRegistered,
            closeCalls: 0,
            canceledPendingRequestCounts: [],
            cancelErrors: [],
        };
        // net-snmp arms a request's retry timer once the datagram has been sent.
        session.registerRequest = (request) => {
            const result = originalRegisterRequest(request);
            requestRegistered.resolve();
            return result;
        };
        session.cancelRequests = (error) => {
            capture.canceledPendingRequestCounts.push(session.reqCount);
            capture.cancelErrors.push(error);
            return originalCancelRequests(error);
        };
        session.close = () => {
            capture.closeCalls++;
            return originalClose();
        };
        session.once("close", socketClosed.resolve);
        created.resolve(capture);
        return session;
    };

    try {
        return await run(created);
    } finally {
        if (capture?.session.reqCount) {
            capture.session.cancelRequests(new Error("test cleanup"));
        }
        if (capture?.closeCalls === 0) {
            await settleWithin(capture.socketClosed.promise, 50);
        }
        if (capture?.closeCalls === 0) {
            try {
                capture.session.close();
            } catch {}
        }
        snmp.createSession = originalCreateSession;
    }
}

/** Waits for the request of a check. A check that ends first, for example at its deadline, will not send one. */
async function requestOf(result, fixture) {
    await Promise.race([
        fixture.requestArrived.promise,
        result.then((cause) => {
            throw new Error("The check ended before its request arrived", { cause });
        }),
    ]);
}

async function expectProviderStop(monitor, check, fixture) {
    // The timeout also covers connecting, so its clock stands still until the request has arrived.
    jest.useFakeTimers();
    try {
        const result = check().catch((error) => error);
        monitor.activeHeartbeat = result.then(() => {});
        await requestOf(result, fixture);
        const stopping = monitor.stop();
        jest.advanceTimersByTime(monitor.timeout * 1000);
        jest.useRealTimers();
        expect(await settleWithin(stopping, 2_000)).toBe(true);
        expect(await result).toBeInstanceOf(Error);
        await settleWithin(Promise.all([...fixture.sockets].map((socket) => once(socket, "close"))), 2_000);
        expect(fixture.sockets.size).toBe(0);
    } finally {
        jest.useRealTimers();
    }
}

describe("monitor provider timeout cleanup", () => {
    // A test that runs into its limit does not reach its own cleanup before the next one starts.
    afterEach(() => jest.useRealTimers());

    test("SNMP enforces one deadline for 100 retries and closes the live UDP session", async () => {
        const fixture = await createHangingUdpServer();
        try {
            await captureRealSnmpSession(async (created) => {
                // The deadline and net-snmp's retry timers run on the fake clock, so host
                // load cannot move them; the UDP socket and its datagrams stay real.
                jest.useFakeTimers();
                let result;
                let capture;
                let error;
                try {
                    result = new SNMPMonitorType()
                        .check(snmpMonitor({ port: fixture.port }), {})
                        .catch((error) => error);
                    capture = await created.promise;
                    await requestOf(result, fixture);
                    await capture.requestRegistered.promise;

                    // The 101 tries share the 100 ms budget (1 ms each) instead of each getting all
                    // of it. The split is checked through the session options: net-snmp re-arms a
                    // retry only after the real send callback, so few retries run on the fake clock.
                    expect(capture.options.retries).toBe(100);
                    expect(capture.options.timeout).toBe(1);

                    // Still live 1 ms before the deadline.
                    jest.advanceTimersByTime(99);
                    expect(capture.session.reqCount).toBe(1);

                    // The deadline fires synchronously inside advanceTimersByTime and cancels the
                    // live request. Check that before awaiting, so a late or missing deadline fails
                    // here instead of hanging until the test timeout with the fake clock still on.
                    jest.advanceTimersByTime(1);
                    expect(capture.cancelErrors).toHaveLength(1);
                    expect(capture.session.reqCount).toBe(0);
                    error = await result;
                    expect(error).toBeInstanceOf(Error);
                    expect(error.message).toBe("SNMP request timed out after 0.1 seconds");
                } finally {
                    jest.useRealTimers();
                }

                await capture.socketClosed.promise;
                expect(capture.closeCalls).toBe(1);
                // The deadline cancels the live request first; net-snmp's close handler cancels again.
                expect(capture.cancelErrors[0]).toBe(error);
                expect(capture.canceledPendingRequestCounts[0]).toBe(1);
                expect(capture.session.reqCount).toBe(0);
                expect(fixture.requests).toBeGreaterThan(0);
            });
        } finally {
            await fixture.close();
        }
    });

    test("SNMP sanitizes legacy 1000 retries and lets monitor stop await real cleanup", async () => {
        const fixture = await createHangingUdpServer();
        try {
            await captureRealSnmpSession(async (created) => {
                // The deadline runs on the fake clock, so it cannot pass before the request arrives.
                jest.useFakeTimers();
                let settlements = 0;
                let capture;
                try {
                    const monitor = new Monitor();
                    Object.assign(monitor, snmpMonitor({ port: fixture.port, maxretries: 1000 }));
                    const check = new SNMPMonitorType().check(monitor, {});
                    const result = check.then(
                        () => {
                            settlements++;
                        },
                        (error) => {
                            settlements++;
                            return error;
                        }
                    );
                    monitor.activeHeartbeat = result.then(() => {});
                    capture = await created.promise;
                    await requestOf(result, fixture);
                    await capture.requestRegistered.promise;
                    expect(capture.session.retries).toBe(0);

                    let hasStopped = false;
                    const stopping = monitor.stop().then(() => {
                        hasStopped = true;
                    });
                    jest.advanceTimersByTime(99);
                    await new Promise((resolve) => process.nextTick(resolve));
                    expect(hasStopped).toBe(false);

                    // Check the cancellation before awaiting, so a late deadline fails here instead of hanging.
                    jest.advanceTimersByTime(1);
                    expect(capture.cancelErrors).toHaveLength(1);
                    await stopping;
                    expect(await result).toBeInstanceOf(Error);
                } finally {
                    jest.useRealTimers();
                }

                await capture.socketClosed.promise;
                expect(capture.closeCalls).toBe(1);
                expect(capture.canceledPendingRequestCounts).toContain(1);
                await Bun.sleep(25);
                expect(settlements).toBe(1);
                expect(capture.session.reqCount).toBe(0);
            });
        } finally {
            await fixture.close();
        }
    });

    test("SNMP closes once across success, callback error, and synchronous session creation failure", async () => {
        const originalCreateSession = snmp.createSession;
        try {
            for (const outcome of ["success", "error", "empty"]) {
                const session = new EventEmitter();
                let callbacks = 0;
                let closeCalls = 0;
                session.close = () => {
                    closeCalls++;
                };
                session.cancelRequests = () => {};
                session.get = (_oids, callback) => {
                    callbacks++;
                    if (outcome === "success") {
                        callback(null, [{ type: snmp.ObjectType.OctetString, value: "ok" }]);
                        callback(new Error("late callback"));
                    } else if (outcome === "error") {
                        callback(new Error("expected callback error"));
                        callback(null, [{ type: snmp.ObjectType.OctetString, value: "late" }]);
                    } else {
                        callback(null, []);
                    }
                };
                snmp.createSession = () => session;
                const heartbeat = {};
                const check = new SNMPMonitorType().check(snmpMonitor(), heartbeat);
                if (outcome === "success") {
                    await check;
                    expect(heartbeat.status).toBe(1);
                } else if (outcome === "empty") {
                    await expect(check).rejects.toThrow("No varbinds returned from SNMP session");
                } else {
                    await expect(check).rejects.toThrow("expected callback error");
                }
                expect(callbacks).toBe(1);
                expect(closeCalls).toBe(1);
            }

            snmp.createSession = () => {
                throw new Error("session creation failed");
            };
            await expect(new SNMPMonitorType().check(snmpMonitor(), {})).rejects.toThrow("session creation failed");
        } finally {
            snmp.createSession = originalCreateSession;
        }
    });

    test("SNMP deadline deterministically cancels once and ignores a late callback", async () => {
        const originalCreateSession = snmp.createSession;
        const session = new EventEmitter();
        let callback;
        let cancelCalls = 0;
        let closeCalls = 0;
        let settlements = 0;
        session.get = (_oids, response) => {
            callback = response;
        };
        session.cancelRequests = (error) => {
            cancelCalls++;
            callback(error);
        };
        session.close = () => {
            closeCalls++;
        };
        snmp.createSession = () => session;
        jest.useFakeTimers();
        try {
            const result = new SNMPMonitorType().check(snmpMonitor(), {}).then(
                () => {
                    settlements++;
                },
                (error) => {
                    settlements++;
                    return error;
                }
            );
            jest.advanceTimersByTime(99);
            await Promise.resolve();
            expect(settlements).toBe(0);
            jest.advanceTimersByTime(1);
            expect(await result).toBeInstanceOf(Error);
            expect(cancelCalls).toBe(1);
            expect(closeCalls).toBe(1);
            expect(settlements).toBe(1);

            callback(null, [{ type: snmp.ObjectType.OctetString, value: "late" }]);
            await Promise.resolve();
            expect(settlements).toBe(1);
            expect(closeCalls).toBe(1);
        } finally {
            jest.useRealTimers();
            snmp.createSession = originalCreateSession;
        }
    });

    test("gRPC stop enforces monitor timeout and cancels the active call", async () => {
        const fixture = await createHangingGrpcServer();
        const monitor = new Monitor();
        Object.assign(monitor, {
            timeout: 0.1,
            grpcUrl: `127.0.0.1:${fixture.port}`,
            grpcProtobuf: testProto,
            grpcServiceName: "test.TestService",
            grpcMethod: "echo",
            grpcBody: JSON.stringify({ message: "test" }),
            keyword: "SUCCESS",
            grpcEnableTls: false,
            isInvertKeyword: () => false,
        });
        // The timeout also covers connecting, so its clock stands still until the request has arrived.
        jest.useFakeTimers();
        try {
            const result = new GrpcKeywordMonitorType().check(monitor, {}).catch((error) => error);
            monitor.activeHeartbeat = result.then(() => {});
            await requestOf(result, fixture);

            const stopping = monitor.stop();
            jest.advanceTimersByTime(100);
            jest.useRealTimers();
            expect(await settleWithin(stopping, 2_000)).toBe(true);
            expect(await settleWithin(fixture.requestCanceled.promise, 2_000)).toBe(true);
            expect(await result).toBeInstanceOf(Error);
        } finally {
            jest.useRealTimers();
            fixture.server.forceShutdown();
        }
    });

    test("PostgreSQL stop enforces monitor timeout and destroys the active socket", async () => {
        const fixture = await createHangingTcpServer();
        const monitor = new Monitor();
        Object.assign(monitor, {
            timeout: 0.1,
            databaseConnectionString: `postgresql://user:pass@127.0.0.1:${fixture.port}/db`,
            databaseQuery: "SELECT 1",
        });
        try {
            await expectProviderStop(monitor, () => new PostgresMonitorType().check(monitor, {}), fixture);
        } finally {
            await fixture.close();
        }
    });

    test("PostgreSQL legacy malformed timeout falls back and lets stop close the socket", async () => {
        const fixture = await createHangingTcpServer();
        const monitor = new Monitor();
        Object.assign(monitor, {
            interval: 1,
            timeout: "bogus",
            databaseConnectionString: `postgresql://user:pass@127.0.0.1:${fixture.port}/db`,
            databaseQuery: "SELECT 1",
        });
        const result = new PostgresMonitorType().check(monitor, {}).catch((error) => error);
        monitor.activeHeartbeat = result.then(() => {});
        let stopping;
        let stoppedByDeadline;
        try {
            await requestOf(result, fixture);
            stopping = monitor.stop();
            stoppedByDeadline = await settleWithin(stopping, 1_500);
            if (!stoppedByDeadline) {
                for (const socket of fixture.sockets) {
                    socket.destroy();
                }
            }
            await stopping;

            expect(stoppedByDeadline).toBe(true);
            expect(await result).toBeInstanceOf(Error);
        } finally {
            for (const socket of fixture.sockets) {
                socket.destroy();
            }
            await stopping?.catch(() => {});
            await fixture.close();
        }
    });

    test("MongoDB stop enforces monitor timeout and closes the active socket", async () => {
        const fixture = await createHangingTcpServer();
        const monitor = new Monitor();
        Object.assign(monitor, {
            timeout: 0.1,
            databaseConnectionString: `mongodb://127.0.0.1:${fixture.port}/db?directConnection=true`,
        });
        try {
            await expectProviderStop(monitor, () => new MongodbMonitorType().check(monitor, {}), fixture);
        } finally {
            await fixture.close();
        }
    });

    test("MySQL stop enforces monitor timeout and destroys the active socket", async () => {
        const fixture = await createHangingTcpServer();
        const monitor = new Monitor();
        Object.assign(monitor, {
            timeout: 0.1,
            databaseConnectionString: `mysql://user:pass@127.0.0.1:${fixture.port}/db`,
            databaseQuery: "SELECT 1",
        });
        try {
            await expectProviderStop(monitor, () => new MysqlMonitorType().check(monitor, {}), fixture);
        } finally {
            await fixture.close();
        }
    });

    test("Redis stop enforces monitor timeout and destroys the active socket", async () => {
        const fixture = await createHangingTcpServer();
        const monitor = new Monitor();
        Object.assign(monitor, {
            timeout: 0.1,
            databaseConnectionString: `redis://127.0.0.1:${fixture.port}`,
            ignoreTls: false,
        });
        try {
            await expectProviderStop(monitor, () => new RedisMonitorType().check(monitor, {}), fixture);
        } finally {
            await fixture.close();
        }
    });

    test("SMTP stop enforces monitor timeout and closes the active socket", async () => {
        const fixture = await createHangingTcpServer();
        const monitor = new Monitor();
        Object.assign(monitor, {
            timeout: 0.1,
            hostname: "127.0.0.1",
            port: fixture.port,
            smtpSecurity: "nostarttls",
        });
        try {
            await expectProviderStop(monitor, () => new SMTPMonitorType().check(monitor, {}), fixture);
        } finally {
            await fixture.close();
        }
    });

    test("MQTT stop enforces monitor timeout and forcibly closes the active socket", async () => {
        const fixture = await createHangingTcpServer();
        const monitor = new Monitor();
        Object.assign(monitor, {
            timeout: 0.1,
            hostname: "127.0.0.1",
            port: fixture.port,
            mqttTopic: "health",
            mqttSuccessMessage: "ok",
        });
        try {
            await expectProviderStop(monitor, () => new MqttMonitorType().check(monitor, {}), fixture);
        } finally {
            await fixture.close();
        }
    });

    test("process monitor timeout kills a child that ignores SIGTERM", async () => {
        const started = performance.now();
        const result = await runCommand("sh", ["-c", "trap '' TERM; while :; do :; done"], { timeout: 50 });
        expect(performance.now() - started).toBeLessThan(500);
        expect(result.code).not.toBe(0);
    });
});
