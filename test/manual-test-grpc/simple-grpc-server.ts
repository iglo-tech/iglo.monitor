import grpc from "@grpc/grpc-js";
import protoLoader from "@grpc/proto-loader";

const packageDef = protoLoader.loadSync("echo.proto", {});
const grpcObject = grpc.loadPackageDefinition(packageDef);
const { echo } = grpcObject;
if (!echo || !("EchoService" in echo) || typeof echo.EchoService !== "function") {
    throw new Error("Missing echo.EchoService in echo.proto");
}

interface Message {
    message: string;
}

function Echo(call: grpc.ServerUnaryCall<Message, Message>, callback: grpc.sendUnaryData<Message>) {
    callback(null, { message: call.request.message });
}

const server = new grpc.Server();
server.addService(echo.EchoService.service, { Echo });
server.bindAsync("0.0.0.0:50051", grpc.ServerCredentials.createInsecure(), () => {
    console.log("gRPC server running on :50051");
    server.start();
});
