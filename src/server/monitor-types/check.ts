import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import type * as Scope from "effect/Scope";
import { CheckError } from "@/server/connection-error";
import type { CheckFindings } from "@/server/monitor-record";
import { errorMessage } from "@/server/services/error-message";
import { logModule } from "@/server/services/logging";

/** What a check had found when it failed. */
const Findings = Schema.Struct({
    status: Schema.optionalKey(Schema.Number),
    msg: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
    ping: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    response: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

/** The target is down, or could not be asked. */
export class CheckFailed extends Schema.TaggedError<CheckFailed>()("CheckFailed", {
    message: Schema.String,
    /** The error as it was thrown, so that what is private in it can be hidden. */
    cause: Schema.Defect(),
    findings: Schema.optionalKey(Findings),
}) {}

/** What a check keeps for the next one of the same running monitor. */
export interface TypeMemory {
    oauthAccessToken?: { readonly token_type?: unknown; readonly access_token?: unknown; readonly expires_at?: number };
    /** An empty kind of MQTT check counts as this one, once there was a message. */
    mqttCheckType?: "keyword";
}

/** The check of a monitor type. */
export interface MonitorCheck<Config> {
    /** The settings that the type reads. It takes every stored value that the check can work with. */
    readonly config: Schema.Decoder<Config>;
    /**
     * Asks the target once. It has a time limit of its own, and releases what it opens when its scope closes: after
     * the result, a failure, the limit or an interruption.
     */
    readonly check: (config: Config, memory: TypeMemory) => Effect.Effect<CheckFindings, CheckFailed, Scope.Scope>;
}

/** A check that reads its settings from the monitor itself. */
export type PreparedCheck = (monitor: unknown, memory?: TypeMemory) => Effect.Effect<CheckFindings, CheckFailed>;

/** The failure of a check with what was thrown, or with what says why the target is down. */
export const checkFailed = (cause: unknown) => new CheckFailed({ message: errorMessage(cause), cause });

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();

/** Names the settings and nothing of what is stored in them. */
const unreadable = Effect.fnUntraced(function* (error: Schema.SchemaError) {
    const names = new Set(formatIssue(error.issue).issues.map(({ path }) => String(path?.[0] ?? "settings")));
    const message = `Not checked: the stored ${[...names].join(" and ")} cannot be read. Edit the monitor.`;
    yield* Effect.logWarning(message).pipe(Effect.annotateLogs(logModule("monitor")));
    return yield* new CheckFailed({ message, cause: new CheckError(message) });
});

export const prepareCheck = <Config>({ config, check }: MonitorCheck<Config>): PreparedCheck => {
    const decode = Schema.decodeUnknownEffect(config);
    return (monitor, memory = {}) =>
        decode(monitor, { errors: "all" }).pipe(
            Effect.catchTag("SchemaError", unreadable),
            Effect.flatMap((settings) => Effect.scoped(check(settings, memory)))
        );
};
