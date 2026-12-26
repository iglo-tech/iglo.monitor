import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { isIP } from "node:net";
import type { Socket } from "node:net";
import { checkServerIdentity } from "node:tls";
import type { ConnectionOptions } from "node:tls";
import grpc from "@grpc/grpc-js";
import protojs from "protobufjs";
import { UP } from "@/constants";
import { checkedText, CheckError, checkError, Excerpt } from "@/server/connection-error";
import { parseJsonSetting } from "@/server/json-setting";
import { CheckFailed, checkFailed } from "@/server/monitor-types/check";
import type { MonitorCheck } from "@/server/monitor-types/check";
import { withConnection } from "@/server/monitor-types/connection";
import { pending } from "@/server/monitor-types/pending";

/** The most of an answer that a failed check shows. */
const SHOWN_LENGTH = 50;

/** The other columns stay, so that the message of an up check hides what is private in them. */
const GrpcSettings = Schema.StructWithRest(
    Schema.Struct({
        grpc_url: Schema.NullOr(Schema.String),
        grpc_protobuf: Schema.NullOr(Schema.String),
        grpc_service_name: Schema.NullOr(Schema.String),
        grpc_method: Schema.Unknown,
        grpc_body: Schema.Unknown,
        grpc_enable_tls: Schema.Boolean,
        keyword: Schema.Unknown,
        invert_keyword: Schema.Boolean,
        timeout: Schema.Number,
    }),
    [Schema.Record(Schema.String, Schema.Unknown)]
);
type GrpcSettings = typeof GrpcSettings.Type;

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
        const connector: ReturnType<typeof createSecureConnector> & {
            readonly connectionOptions?: ConnectionOptions & { readonly host?: string };
        } = createSecureConnector(...args);
        const options = connector.connectionOptions;
        const host = options?.host;
        if (options !== undefined && host !== undefined && isIP(host) !== 0) {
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
                // oxlint-disable-next-line iglo/no-raw-async -- The library calls this and expects a Promise.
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

interface FeatureRoot {
    readonly _edition?: string;
    _resolveFeaturesRecursive(edition?: string): void;
}

/** The library rejects an empty setting itself, with the text that the monitor shows. */
const asGiven = (setting: string | null) => setting as string;

/** The service of the file of a monitor, and the client that it asks through. */
function openService(settings: GrpcSettings) {
    const { root } = protojs.parse(asGiven(settings.grpc_protobuf));
    // parse() leaves the features unresolved that decide how packed fields, groups and missing required fields
    // are encoded. The public resolveAll() also resolves every type, so it rejects a file that names an unknown
    // type anywhere, even where the call does not use it.
    const features = root as protojs.Root & FeatureRoot;
    features._resolveFeaturesRecursive(features._edition);
    const definition = root.lookupService(asGiven(settings.grpc_service_name));
    const credentials = settings.grpc_enable_tls ? createTlsCredentials() : grpc.credentials.createInsecure();
    const disconnect = destroyConnectionsWith(credentials);
    // A pool of its own, so that no other check shares a connection that is destroyed here.
    const client = new grpc.Client(asGiven(settings.grpc_url), credentials, { "grpc.use_local_subchannel_pool": 1 });
    const service = definition.create(
        (method, requestData, callback) => {
            // The type also allows a plain function, but the service always gives its method.
            const names = String("fullName" in method ? method.fullName : "")
                .split(".")
                .slice(1);
            const name = names.pop();
            client.makeUnaryRequest(
                `/${names.join(".")}/${name}`,
                (bytes: Uint8Array) => Buffer.from(bytes),
                (bytes: Buffer) => bytes,
                requestData,
                { deadline: Date.now() + settings.timeout * 1000 },
                (error, answer) => callback(error, answer)
            );
        },
        false,
        false
    );
    const cut = () => {
        client.close();
        disconnect();
    };
    return { service, cut };
}

type Settle = (error: Partial<grpc.ServiceError> | null, answer?: unknown) => void;
type ServiceMethod = (this: protojs.rpc.Service, request: unknown, settle: Settle) => void;

const isServiceMethod = (value: unknown): value is ServiceMethod => typeof value === "function";

/** Calls a method, and gives its answer as JSON. */
const call = (service: protojs.rpc.Service, method: string, body: unknown) =>
    Effect.suspend(() => {
        // The methods of the protocol are properties of the service itself, next to its `rpcImpl`. The helpers that it
        // inherits, such as `end`, never call back.
        const found: unknown = Object.getOwnPropertyDescriptor(service, method)?.value;
        if (method === "rpcImpl" || !isServiceMethod(found)) {
            return Effect.fail(checkFailed(checkError`The service has no method ${method}`));
        }
        const { outcome, succeed, fail } = pending<string>();
        const settle: Settle = (error, answer) => {
            if (!error) {
                succeed(JSON.stringify(answer));
            } else if (error.code === grpc.status.CANCELLED) {
                succeed(`${error.code} is considered OK because ${error.details}`);
            } else {
                fail(error);
            }
        };
        return Effect.try({
            try: () => {
                found.call(service, parseJsonSetting(String(body ?? undefined)), settle);
            },
            catch: checkFailed,
        }).pipe(Effect.andThen(outcome));
    });

/** Calls a method and looks for a keyword in its answer. */
export const grpcKeywordCheck: MonitorCheck<GrpcSettings> = {
    config: GrpcSettings,
    check: Effect.fnUntraced(function* (settings) {
        const start = yield* Clock.currentTimeMillis;
        const answer = yield* withConnection(
            {
                name: "gRPC",
                open: Effect.try({ try: () => openService(settings), catch: checkFailed }),
                cut: ({ cut }) => cut(),
            },
            settings.timeout * 1000,
            // An empty setting is shown as it always was.
            ({ service }) => call(service, String(settings.grpc_method ?? undefined), settings.grpc_body)
        );
        const ping = (yield* Clock.currentTimeMillis) - start;
        const { keyword, invert_keyword } = settings;
        const isFound = answer.includes(String(keyword));
        if (isFound === invert_keyword) {
            const shown = answer.length > SHOWN_LENGTH ? new Excerpt(answer, SHOWN_LENGTH - 3) : answer;
            const error = isFound
                ? checkError`keyword [${keyword}] is present in [${shown}]`
                : checkError`keyword [${keyword}] is not in [${shown}]`;
            return yield* new CheckFailed({ message: error.message, cause: error, findings: { ping } });
        }
        const msg = isFound
            ? checkedText(settings)`${answer}, keyword [${keyword}] is found`
            : checkedText(settings)`${answer}, keyword [${keyword}] not found`;
        return { status: UP, msg, ping };
    }),
};
