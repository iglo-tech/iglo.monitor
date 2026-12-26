import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import { CheckError, describeConnectionError, hostOf, secretsOfMonitor } from "@/server/connection-error";
import httpClient from "@/server/http-client";
import { checkFailed } from "@/server/monitor-types/check";
import type { MonitorCheck } from "@/server/monitor-types/check";
import { attempt } from "@/server/monitor-types/connection";
import { logModule } from "@/server/services/logging";

/** The other columns stay, so that the reason of a node hides what is private in them. */
const RabbitMqSettings = Schema.StructWithRest(
    Schema.Struct({
        rabbitmq_nodes: Schema.Unknown,
        rabbitmq_username: Schema.Unknown,
        rabbitmq_password: Schema.Unknown,
        timeout: Schema.Number,
    }),
    [Schema.Record(Schema.String, Schema.Unknown)]
);
type RabbitMqSettings = typeof RabbitMqSettings.Type;

const decodeNodes = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Unknown)));

/** The answer of a node that has an alarm. */
const reasonOf = (data: unknown) =>
    // Bug #639: without a reason, the message is empty.
    typeof data === "object" && data !== null && "reason" in data && data.reason !== undefined
        ? String(data.reason)
        : "";

const askNode = Effect.fnUntraced(function* (settings: RabbitMqSettings, node: unknown, timeoutMs: number) {
    const base = String(node);
    const login = `${String(settings.rabbitmq_username || "")}:${String(settings.rabbitmq_password || "")}`;
    const response = yield* attempt((interruption) =>
        httpClient.request({
            // Without a slash at the end, the last part of the path would be replaced.
            url: new URL("api/health/checks/alarms/", base.endsWith("/") ? base : `${base}/`).href,
            method: "get",
            timeout: timeoutMs,
            headers: {
                Accept: "application/json",
                Authorization: `Basic ${Buffer.from(login).toString("base64")}`,
            },
            interruption,
            // An alarm has a reason in its body.
            validateStatus: (status) => status === 200 || status === 503,
        })
    );
    if (response.status === 503) {
        return yield* checkFailed(Object.assign(new Error(reasonOf(response.data)), { code: "HTTP 503" }));
    }
});

/** Asks the nodes one after another until one is healthy. They share the time limit. */
export const rabbitMqCheck: MonitorCheck<RabbitMqSettings> = {
    config: RabbitMqSettings,
    check: Effect.fnUntraced(function* (settings) {
        const nodes = yield* decodeNodes(settings.rabbitmq_nodes).pipe(
            Effect.mapError(() => checkFailed(new CheckError("Invalid RabbitMQ Nodes")))
        );
        if (nodes.length === 0) {
            return yield* checkFailed(new CheckError("No RabbitMQ nodes configured"));
        }
        const timeoutMs = (settings.timeout * 1000) / nodes.length;
        const errors: Array<string> = [];
        for (const [index, node] of nodes.entries()) {
            const answer = yield* Effect.result(askNode(settings, node, timeoutMs));
            if (Result.isSuccess(answer)) {
                const which =
                    nodes.length === 1 ? "Node is reachable" : `One of the ${nodes.length} nodes is reachable`;
                return { status: UP, msg: `${which} and there are no alerts in the cluster` };
            }
            const { cause } = answer.failure;
            const reason = httpClient.isCancel(cause)
                ? "Request timed out"
                : describeConnectionError(cause, secretsOfMonitor(settings), hostOf(node));
            const error = `Node ${index + 1}: ${reason}`;
            yield* Effect.logWarning(error).pipe(Effect.annotateLogs(logModule("rabbitmq")));
            errors.push(error);
        }
        return yield* checkFailed(new CheckError(`All ${errors.length} nodes failed because ${errors.join("; ")}`));
    }),
};
