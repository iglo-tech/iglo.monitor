// @ts-nocheck

import { describe, test, expect } from "bun:test";
import grpc from "@grpc/grpc-js";
import protoLoader from "@grpc/proto-loader";
import { GrpcKeywordMonitorType } from "@/server/monitor-types/grpc";
import { UP, PENDING } from "@/constants";
import fs from "fs";
import path from "path";
import os from "os";

const testProto = `
syntax = "proto3";
package test;

service TestService {
    rpc Echo (EchoRequest) returns (EchoResponse);
}

message EchoRequest {
    string message = 1;
}

message EchoResponse {
    string message = 1;
}
`;

/**
 * Create a gRPC server for testing on an ephemeral port, so parallel test
 * workers and other processes on the host cannot collide on a fixed port.
 * @param {object} methodHandlers Object with method handlers
 * @returns {Promise<{server: grpc.Server, port: number}>} gRPC server instance and its port
 */
async function createTestGrpcServer(methodHandlers) {
    // Write proto to temp file
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-grpc-"));
    const protoPath = path.join(tmpDir, "test.proto");
    fs.writeFileSync(protoPath, testProto);

    // Load proto file
    const packageDefinition = protoLoader.loadSync(protoPath, {
        keepCase: true,
        longs: String,
        enums: String,
        defaults: true,
        oneofs: true,
    });
    // Clean up temp file
    fs.rmSync(tmpDir, { recursive: true, force: true });
    const protoDescriptor = grpc.loadPackageDefinition(packageDefinition);
    const testPackage = protoDescriptor.test;

    const server = new grpc.Server();

    // Add service implementation
    server.addService(testPackage.TestService.service, {
        Echo: (call, callback) => {
            if (methodHandlers.Echo) {
                methodHandlers.Echo(call, callback);
            } else {
                callback(null, { message: call.request.message });
            }
        },
    });

    return new Promise((resolve, reject) => {
        server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, port) => {
            if (err) {
                reject(err);
            } else {
                server.start();
                resolve({ server, port });
            }
        });
    });
}

/**
 * Create a gRPC server that records the encoded requests and replies with the text "ok".
 * @returns {Promise<{server: grpc.Server, port: number, requests: string[]}>} The server, its port and the requests in hex
 */
async function createRawGrpcServer() {
    const requests = [];
    const server = new grpc.Server();
    server.addService(
        {
            Send: {
                path: "/raw.Raw/Send",
                requestStream: false,
                responseStream: false,
                requestSerialize: Buffer.from,
                requestDeserialize: Buffer.from,
                responseSerialize: Buffer.from,
                responseDeserialize: Buffer.from,
            },
        },
        {
            Send(call, callback) {
                requests.push(call.request.toString("hex"));
                callback(null, Buffer.from([0x0a, 2, 0x6f, 0x6b]));
            },
        }
    );
    const port = await new Promise((resolve, reject) => {
        server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, assignedPort) =>
            error ? reject(error) : resolve(assignedPort)
        );
    });
    server.start();
    return { server, port, requests };
}

/**
 * Reserve an ephemeral port and release it, leaving nothing listening there.
 * @returns {number} A port that no server is bound to
 */
function closedPort() {
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = listener.port;
    listener.stop(true);
    return port;
}

describe.skipIf(!!process.env.CI && (process.platform !== "linux" || process.arch !== "x64"))(
    "GrpcKeywordMonitorType",
    () => {
        test("check() sets status to UP when keyword is found in response", async () => {
            const { server, port } = await createTestGrpcServer({
                Echo: (call, callback) => {
                    callback(null, { message: "Hello World with SUCCESS keyword" });
                },
            });

            const grpcMonitor = new GrpcKeywordMonitorType();
            const monitor = {
                grpcUrl: `localhost:${port}`,
                grpcProtobuf: testProto,
                grpcServiceName: "test.TestService",
                grpcMethod: "echo",
                grpcBody: JSON.stringify({ message: "test" }),
                keyword: "SUCCESS",
                invertKeyword: false,
                grpcEnableTls: false,
                isInvertKeyword: () => false,
            };

            const heartbeat = {
                msg: "",
                status: PENDING,
            };

            try {
                await grpcMonitor.check(monitor, heartbeat);
                expect(heartbeat.status).toBe(UP);
                expect(heartbeat.msg.includes("SUCCESS")).toBeTruthy();
                expect(heartbeat.msg.includes("is")).toBeTruthy();
            } finally {
                server.forceShutdown();
            }
        });

        test("check() rejects when keyword is not found in response", async () => {
            const { server, port } = await createTestGrpcServer({
                Echo: (call, callback) => {
                    callback(null, { message: "Hello World without the expected keyword" });
                },
            });

            const grpcMonitor = new GrpcKeywordMonitorType();
            const monitor = {
                grpcUrl: `localhost:${port}`,
                grpcProtobuf: testProto,
                grpcServiceName: "test.TestService",
                grpcMethod: "echo",
                grpcBody: JSON.stringify({ message: "test" }),
                keyword: "MISSING",
                invertKeyword: false,
                grpcEnableTls: false,
                isInvertKeyword: () => false,
            };

            const heartbeat = {
                msg: "",
                status: PENDING,
            };

            try {
                try {
                    await grpcMonitor.check(monitor, heartbeat);
                    expect.unreachable();
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    expect(msg.includes("MISSING")).toBe(true);
                    expect(msg.includes("not")).toBe(true);
                }
            } finally {
                server.forceShutdown();
            }
        });

        test("check() rejects when inverted keyword is present in response", async () => {
            const { server, port } = await createTestGrpcServer({
                Echo: (call, callback) => {
                    callback(null, { message: "Response with ERROR keyword" });
                },
            });

            const grpcMonitor = new GrpcKeywordMonitorType();
            const monitor = {
                grpcUrl: `localhost:${port}`,
                grpcProtobuf: testProto,
                grpcServiceName: "test.TestService",
                grpcMethod: "echo",
                grpcBody: JSON.stringify({ message: "test" }),
                keyword: "ERROR",
                invertKeyword: true,
                grpcEnableTls: false,
                isInvertKeyword: () => true,
            };

            const heartbeat = {
                msg: "",
                status: PENDING,
            };

            try {
                try {
                    await grpcMonitor.check(monitor, heartbeat);
                    expect.unreachable();
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    expect(msg.includes("ERROR")).toBe(true);
                    expect(msg.includes("present")).toBe(true);
                }
            } finally {
                server.forceShutdown();
            }
        });

        test("check() sets status to UP when inverted keyword is not present in response", async () => {
            const { server, port } = await createTestGrpcServer({
                Echo: (call, callback) => {
                    callback(null, { message: "Response without error keyword" });
                },
            });

            const grpcMonitor = new GrpcKeywordMonitorType();
            const monitor = {
                grpcUrl: `localhost:${port}`,
                grpcProtobuf: testProto,
                grpcServiceName: "test.TestService",
                grpcMethod: "echo",
                grpcBody: JSON.stringify({ message: "test" }),
                keyword: "ERROR",
                invertKeyword: true,
                grpcEnableTls: false,
                isInvertKeyword: () => true,
            };

            const heartbeat = {
                msg: "",
                status: PENDING,
            };

            try {
                await grpcMonitor.check(monitor, heartbeat);
                expect(heartbeat.status).toBe(UP);
                expect(heartbeat.msg.includes("ERROR")).toBeTruthy();
                expect(heartbeat.msg.includes("not")).toBeTruthy();
            } finally {
                server.forceShutdown();
            }
        });

        test("check() rejects when the connection drops during the call, also with an inverted keyword", async () => {
            for (const invertKeyword of [false, true]) {
                const { server, port } = await createTestGrpcServer({
                    Echo: () => {
                        server.forceShutdown();
                    },
                });
                const monitor = {
                    grpcUrl: `127.0.0.1:${port}`,
                    grpcProtobuf: testProto,
                    grpcServiceName: "test.TestService",
                    grpcMethod: "echo",
                    grpcBody: JSON.stringify({ message: "test" }),
                    keyword: "SUCCESS",
                    grpcEnableTls: false,
                    timeout: 5,
                    isInvertKeyword: () => invertKeyword,
                };
                const heartbeat = { msg: "", status: PENDING };
                try {
                    await expect(new GrpcKeywordMonitorType().check(monitor, heartbeat)).rejects.toThrow();
                    expect(heartbeat.status).toBe(PENDING);
                } finally {
                    server.forceShutdown();
                }
            }
        });

        test("check() rejects when gRPC server is unreachable", async () => {
            const grpcMonitor = new GrpcKeywordMonitorType();
            const monitor = {
                grpcUrl: `localhost:${closedPort()}`,
                grpcProtobuf: testProto,
                grpcServiceName: "test.TestService",
                grpcMethod: "echo",
                grpcBody: JSON.stringify({ message: "test" }),
                keyword: "SUCCESS",
                invertKeyword: false,
                grpcEnableTls: false,
                isInvertKeyword: () => false,
            };

            const heartbeat = {
                msg: "",
                status: PENDING,
            };

            await expect(grpcMonitor.check(monitor, heartbeat)).rejects.toThrow();
        });

        test("check() truncates long response messages in error output", async () => {
            const longMessage = "A".repeat(100) + " with SUCCESS keyword";

            const { server, port } = await createTestGrpcServer({
                Echo: (call, callback) => {
                    callback(null, { message: longMessage });
                },
            });

            const grpcMonitor = new GrpcKeywordMonitorType();
            const monitor = {
                grpcUrl: `localhost:${port}`,
                grpcProtobuf: testProto,
                grpcServiceName: "test.TestService",
                grpcMethod: "echo",
                grpcBody: JSON.stringify({ message: "test" }),
                keyword: "MISSING",
                invertKeyword: false,
                grpcEnableTls: false,
                isInvertKeyword: () => false,
            };

            const heartbeat = {
                msg: "",
                status: PENDING,
            };

            try {
                try {
                    await grpcMonitor.check(monitor, heartbeat);
                    expect.unreachable();
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    expect(msg.includes("...")).toBe(true);
                }
            } finally {
                server.forceShutdown();
            }
        });

        test.each([
            ["packed numbers in proto3", 'syntax = "proto3";', "repeated int32 ids = 1;", { ids: [1, 2] }, "0a020102"],
            [
                "unpacked numbers in proto2",
                'syntax = "proto2";',
                "repeated int32 ids = 1;",
                { ids: [1, 2] },
                "08010802",
            ],
            ["a missing required field", "", "required int32 id = 1;", {}, "0800"],
            ["a group", "", "optional group G = 1 { optional string a = 2; }", { g: { a: "x" } }, "0b1201780c"],
        ])("check() sends %s", async (_name, syntax, field, body, expected) => {
            const { server, port, requests } = await createRawGrpcServer();
            const heartbeat = { msg: "", status: PENDING };
            try {
                await new GrpcKeywordMonitorType().check(
                    {
                        grpcUrl: `127.0.0.1:${port}`,
                        // The type of the unused message is unknown, as when a file imports another one.
                        grpcProtobuf: `${syntax} package raw; message Request { ${field} }
                            message Unused { ${syntax.includes("3") ? "" : "optional"} other.Unknown value = 1; }
                            message Reply { ${syntax.includes("3") ? "" : "optional"} string text = 1; }
                            service Raw { rpc Send (Request) returns (Reply); }`,
                        grpcServiceName: "raw.Raw",
                        grpcMethod: "send",
                        grpcBody: JSON.stringify(body),
                        keyword: "ok",
                        grpcEnableTls: false,
                        isInvertKeyword: () => false,
                    },
                    heartbeat
                );
            } finally {
                server.forceShutdown();
            }
            expect(requests).toEqual([expected]);
            expect(heartbeat).toMatchObject({ status: UP, msg: '{"text":"ok"}, keyword [ok] is found' });
        });
    }
);
