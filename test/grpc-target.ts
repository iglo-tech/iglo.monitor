import grpc from "@grpc/grpc-js";

const same = (value: Buffer) => value;
const bytes = {
    requestStream: false,
    responseStream: false,
    requestSerialize: same,
    requestDeserialize: same,
    responseSerialize: same,
    responseDeserialize: same,
};

type Reply = (error: Partial<grpc.ServiceError> | null, answer?: Buffer) => void;

/** A gRPC server with one method. It gets the bytes of the request, and answers with bytes. */
export async function grpcTarget(
    path: string,
    answer: (request: Buffer, reply: Reply) => void,
    { host = "127.0.0.1", credentials = grpc.ServerCredentials.createInsecure() } = {}
) {
    const server = new grpc.Server();
    server.addService(
        { Method: { path, ...bytes } },
        { Method: (call: { readonly request: Buffer }, reply: Reply) => answer(call.request, reply) }
    );
    const port = await new Promise<number>((resolve, reject) => {
        server.bindAsync(`${host}:0`, credentials, (error, bound) => (error ? reject(error) : resolve(bound)));
    });
    const stop = () => server.forceShutdown();
    return { port, stop, [Symbol.dispose]: stop };
}
