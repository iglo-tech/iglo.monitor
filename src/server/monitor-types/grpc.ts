// @ts-nocheck

import { checkedText, CheckError, checkError, Excerpt } from "@/server/connection-error";
import { parseJsonSetting } from "@/server/json-setting";
import { MonitorType } from "@/server/monitor-types/monitor-type";
import { UP } from "@/constants";
import { log } from "@/server/logger";
import dayjs from "dayjs";
import grpc from "@grpc/grpc-js";
import protojs from "protobufjs";
import { isIP } from "node:net";
import type { Socket } from "node:net";
import { checkServerIdentity } from "node:tls";

/**
 * The library sends the host as the TLS server name. An address is not allowed there, and the library has no option
 * to leave the name out. Without a name, the certificate is still checked against the address.
 * @returns {grpc.ChannelCredentials} Credentials that verify the server
 */
function createTlsCredentials() {
    const credentials = grpc.credentials.createSsl();
    const createSecureConnector: typeof credentials._createSecureConnector =
        credentials._createSecureConnector.bind(credentials);
    credentials._createSecureConnector = (...args) => {
        const connector = createSecureConnector(...args);
        const options = connector.connectionOptions;
        const { host } = options;
        if (isIP(host)) {
            options.servername = "";
            options.checkServerIdentity = (_name, certificate) => checkServerIdentity(host, certificate);
        }
        return connector;
    };
    return credentials;
}

/**
 * Closing a client says goodbye to the server and waits for the answer, which a silent one never gives. This destroys
 * what the credentials have connected, also a connection that is made only after the call.
 */
function destroyConnectionsWith(credentials: grpc.ChannelCredentials) {
    const sockets = new Set<Socket>();
    let isDone = false;
    const createSecureConnector: typeof credentials._createSecureConnector =
        credentials._createSecureConnector.bind(credentials);
    credentials._createSecureConnector = (...args) => {
        const connector = createSecureConnector(...args);
        const connect: typeof connector.connect = connector.connect.bind(connector);
        connector.connect = (socket) => {
            if (isDone) {
                socket.destroy();
                return Promise.reject(new CheckError("The check has ended"));
            }
            sockets.add(socket);
            return connect(socket);
        };
        return connector;
    };
    return () => {
        isDone = true;
        for (const socket of sockets) {
            socket.destroy();
        }
    };
}

class GrpcKeywordMonitorType extends MonitorType {
    name = "grpc-keyword";

    /**
     * @inheritdoc
     */
    async check(monitor, heartbeat, _server) {
        const startTime = dayjs().valueOf();
        const { service, client, disconnect } = this.constructGrpcService(
            monitor.grpcUrl,
            monitor.grpcProtobuf,
            monitor.grpcServiceName,
            monitor.grpcEnableTls,
            (monitor.timeout ?? 20) * 1000
        );
        let response;
        try {
            response = await this.grpcQuery(service, monitor.grpcMethod, monitor.grpcBody);
        } finally {
            client.close();
            disconnect();
        }
        heartbeat.ping = dayjs().valueOf() - startTime;
        log.debug(this.name, `gRPC response: ${response.length} characters`);
        let keywordFound = response.toString().includes(monitor.keyword);
        if (keywordFound !== !monitor.isInvertKeyword()) {
            log.debug(
                this.name,
                `gRPC keyword is ${keywordFound ? "present" : "not"} in ${response.length} characters`
            );

            const shown = response.length > 50 ? new Excerpt(response.toString(), 47) : response;

            throw keywordFound
                ? checkError`keyword [${monitor.keyword}] is present in [${shown}]`
                : checkError`keyword [${monitor.keyword}] is not in [${shown}]`;
        }
        heartbeat.status = UP;
        heartbeat.msg = keywordFound
            ? checkedText(monitor)`${response}, keyword [${monitor.keyword}] is found`
            : checkedText(monitor)`${response}, keyword [${monitor.keyword}] not found`;
    }

    /**
     * Create gRPC client
     * @param {string} url grpc Url
     * @param {string} protobufData grpc ProtobufData
     * @param {string} serviceName grpc ServiceName
     * @param {string} enableTls grpc EnableTls
     * @param {number} timeout Request deadline in milliseconds
     * @returns {{service: grpc.Service, client: grpc.Client}} grpc Service and client
     */
    constructGrpcService(url, protobufData, serviceName, enableTls, timeout) {
        const protocObject = protojs.parse(protobufData);
        // parse() leaves the features unresolved that decide how packed fields, groups and missing required fields
        // are encoded. The public resolveAll() also resolves every type, so it rejects a file that names an unknown
        // type anywhere, even where the call does not use it.
        protocObject.root._resolveFeaturesRecursive(protocObject.root._edition);
        const protoServiceObject = protocObject.root.lookupService(serviceName);
        const Client = grpc.makeGenericClientConstructor({});
        const credentials = enableTls ? createTlsCredentials() : grpc.credentials.createInsecure();
        const disconnect = destroyConnectionsWith(credentials);
        // A pool of its own, so that no other check shares a connection that is destroyed here.
        const client = new Client(url, credentials, { "grpc.use_local_subchannel_pool": 1 });
        const service = protoServiceObject.create(
            (method, requestData, cb) => {
                const fullServiceName = method.fullName;
                const serviceFQDN = fullServiceName.split(".");
                const serviceMethod = serviceFQDN.pop();
                const serviceMethodClientImpl = `/${serviceFQDN.slice(1).join(".")}/${serviceMethod}`;
                log.debug(this.name, `gRPC method ${serviceMethodClientImpl}`);
                client.makeUnaryRequest(
                    serviceMethodClientImpl,
                    (arg) => arg,
                    (arg) => arg,
                    requestData,
                    { deadline: Date.now() + timeout },
                    cb
                );
            },
            false,
            false
        );
        return { service, client, disconnect };
    }

    /**
     * Create gRPC client stib
     * @param {grpc.Service} service grpc Url
     * @param {string} method grpc Method
     * @param {string} body grpc Body
     * @returns {Promise<string>} Result of gRPC query
     */
    async grpcQuery(service, method, body) {
        return new Promise((resolve, reject) => {
            try {
                // The methods of the protocol are properties of the service itself, next to its `rpcImpl`. The helpers
                // that it inherits, such as `end`, never call back.
                if (method === "rpcImpl" || !Object.hasOwn(service, method) || typeof service[method] !== "function") {
                    reject(checkError`The service has no method ${method}`);
                    return;
                }
                service[method](parseJsonSetting(body), (err, response) => {
                    if (err) {
                        if (err.code === 1) {
                            log.debug(this.name, `ignoring ${err.code}, as code=1 is considered OK`);
                            resolve(`${err.code} is considered OK because ${err.details}`);
                        } else {
                            reject(err);
                        }
                        return;
                    }
                    resolve(JSON.stringify(response));
                });
            } catch (err) {
                reject(err);
            }
        });
    }
}

export { GrpcKeywordMonitorType };
