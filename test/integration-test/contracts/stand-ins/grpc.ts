/** A gRPC server with one service, `test.Shop`. */
import grpc from "@grpc/grpc-js";
import protoLoader from "@grpc/proto-loader";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { eventually } from "@/../test/integration-test/contracts/monitor-checks";

export const proto = `
syntax = "proto3";
package test;
service Shop { rpc Echo (Text) returns (Text); }
message Text { string message = 1; }
`;

function isService(
    definition: protoLoader.AnyDefinition
): definition is protoLoader.AnyDefinition & grpc.ServiceDefinition {
    return "Echo" in definition;
}

const failures = new Map([
    ["fail", { code: grpc.status.INTERNAL, details: "The shop is broken" }],
    ["cancel", { code: grpc.status.CANCELLED, details: "The order is cancelled" }],
]);

/**
 * A gRPC server that answers `Echo` with what it was sent: never if that is "mute", after two seconds if it starts with
 * "slow". It fails if that is "fail" or "cancel".
 */
export async function grpcServer() {
    const muted = Promise.withResolvers<void>();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-proto-"));
    const file = path.join(directory, "shop.proto");
    fs.writeFileSync(file, proto);
    const service = protoLoader.loadSync(file)["test.Shop"];
    fs.rmSync(directory, { recursive: true, force: true });
    if (!service || !isService(service)) {
        throw new Error("The protobuf file has no Shop service");
    }
    const target = new grpc.Server();
    target.addService(service, {
        Echo: (
            call: { request: { message: string } },
            reply: (error: Partial<grpc.ServiceError> | null, value?: unknown) => void
        ) => {
            const { message } = call.request;
            if (message === "mute") {
                muted.resolve();
            } else {
                setTimeout(
                    () => reply(failures.get(message) ?? null, call.request),
                    message.startsWith("slow") ? 2000 : 0
                );
            }
        },
    });
    const port = await new Promise<number>((resolve, reject) => {
        target.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, bound) =>
            error ? reject(error) : resolve(bound)
        );
    });
    // The server does not tell who is connected, so its clients come through here.
    const sockets = new Set<net.Socket>();
    const gate = net.createServer((socket) => {
        sockets.add(socket);
        const upstream = net.connect(port, "127.0.0.1");
        socket.pipe(upstream).pipe(socket);
        socket.on("error", () => socket.destroy());
        upstream.on("error", () => socket.destroy());
        socket.on("close", () => {
            sockets.delete(socket);
            upstream.destroy();
        });
    });
    await once(gate.listen(0, "127.0.0.1"), "listening");
    const address = gate.address();
    if (address === null || typeof address === "string") {
        throw new Error("The gate has no port");
    }
    return {
        port: address.port,
        muted: muted.promise,
        /** Waits until every client has gone. */
        allClosed: (timeout = 5000) => eventually(() => sockets.size === 0, timeout),
        stop: () => {
            gate.close();
            target.forceShutdown();
        },
    };
}
