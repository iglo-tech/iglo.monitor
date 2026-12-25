import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type { CertificateObserver } from "@/server/certificate-observer";
import type { CheckFindings } from "@/server/monitor-record";
import { prepareCheck } from "@/server/monitor-types/check";
import type { PreparedCheck, TypeMemory } from "@/server/monitor-types/check";
import { snmpCheck } from "@/server/monitor-types/snmp";
import { makePortCheck } from "@/server/monitor-types/tcp";
import { webSocketCheck, webSocketOptions } from "@/server/monitor-types/websocket-upgrade";

/** The settings by the names that the old types used, with any value. */
interface Settings {
    readonly id?: unknown;
    readonly name?: unknown;
    readonly url?: unknown;
    readonly hostname?: unknown;
    readonly port?: unknown;
    readonly timeout?: unknown;
    readonly accepted_statuscodes_json?: unknown;
    readonly headers?: unknown;
    readonly authMethod?: unknown;
    readonly basic_auth_user?: unknown;
    readonly basic_auth_pass?: unknown;
    readonly bearer_token?: unknown;
    readonly oauth_token_url?: unknown;
    readonly oauth_client_id?: unknown;
    readonly oauth_client_secret?: unknown;
    readonly oauth_scopes?: unknown;
    readonly oauth_audience?: unknown;
    readonly oauth_auth_method?: unknown;
    readonly wsSubprotocol?: unknown;
    readonly wsIgnoreSecWebsocketAcceptHeader?: unknown;
    readonly expectedTlsAlert?: unknown;
    readonly expected_tls_alert?: unknown;
    readonly smtpSecurity?: unknown;
    readonly tlsCert?: unknown;
    readonly tlsKey?: unknown;
    readonly tlsCa?: unknown;
    readonly isEnabledExpiryNotification?: () => boolean;
    readonly getIgnoreTls?: () => boolean;
}

const columnsOf = (monitor: Settings) => ({
    id: monitor.id ?? 1,
    name: monitor.name ?? null,
    url: monitor.url ?? null,
    hostname: monitor.hostname ?? null,
    port: monitor.port ?? null,
    timeout: Number(monitor.timeout ?? 20),
    accepted_statuscodes_json: monitor.accepted_statuscodes_json ?? null,
    headers: monitor.headers ?? null,
    auth_method: monitor.authMethod ?? null,
    basic_auth_user: monitor.basic_auth_user ?? null,
    basic_auth_pass: monitor.basic_auth_pass ?? null,
    bearer_token: monitor.bearer_token ?? null,
    oauth_token_url: monitor.oauth_token_url ?? null,
    oauth_client_id: monitor.oauth_client_id ?? null,
    oauth_client_secret: monitor.oauth_client_secret ?? null,
    oauth_scopes: monitor.oauth_scopes ?? null,
    oauth_audience: monitor.oauth_audience ?? null,
    oauth_auth_method: monitor.oauth_auth_method ?? null,
    ws_subprotocol: monitor.wsSubprotocol ?? null,
    ws_ignore_sec_websocket_accept_header: Boolean(monitor.wsIgnoreSecWebsocketAcceptHeader),
    expected_tls_alert: monitor.expectedTlsAlert ?? monitor.expected_tls_alert ?? null,
    smtp_security: monitor.smtpSecurity ?? null,
    expiry_notification: monitor.isEnabledExpiryNotification?.() ?? false,
    ignore_tls: monitor.getIgnoreTls?.() ?? false,
    tls_cert: monitor.tlsCert ?? null,
    tls_key: monitor.tlsKey ?? null,
    tls_ca: monitor.tlsCa ?? null,
});

/** The options of the handshake for a monitor with these settings. */
export const webSocketOptionsOf = (monitor: Settings) => Effect.runPromise(webSocketOptions(columnsOf(monitor), {}));

/** Runs a rewritten type as the old ones ran: it fills in the beat, and fails with what was thrown. */
async function runAsClass(
    run: PreparedCheck,
    monitor: Settings,
    beat: Partial<CheckFindings>,
    signal?: AbortSignal,
    memory?: TypeMemory
) {
    const outcome = await Effect.runPromise(Effect.result(run(columnsOf(monitor), memory)), { signal });
    if (Result.isFailure(outcome)) {
        Object.assign(beat, outcome.failure.findings);
        throw outcome.failure.cause;
    }
    Object.assign(beat, outcome.success);
}

export const webSocketType = (memory?: TypeMemory) => ({
    check: (
        monitor: Settings,
        beat: Partial<CheckFindings> = {},
        _server?: unknown,
        _context?: unknown,
        signal?: AbortSignal
    ) => runAsClass(prepareCheck(webSocketCheck), monitor, beat, signal, memory),
});

export const portType = () => ({
    check: (
        monitor: Settings,
        beat: Partial<CheckFindings> = {},
        { certificates }: { readonly certificates: CertificateObserver },
        _context?: unknown,
        signal?: AbortSignal
    ) => runAsClass(prepareCheck(makePortCheck(certificates)), monitor, beat, signal),
});

const snmpColumnsOf = (monitor: SnmpMonitor) => ({
    hostname: monitor.hostname ?? null,
    port: monitor.port ?? null,
    timeout: monitor.timeout ?? null,
    maxretries: monitor.maxretries ?? 0,
    snmp_version: monitor.snmpVersion ?? null,
    snmp_v3_username: monitor.snmp_v3_username ?? null,
    radius_password: monitor.radiusPassword ?? null,
    snmp_oid: monitor.snmpOid ?? null,
    json_path: monitor.jsonPath ?? null,
    json_path_operator: monitor.jsonPathOperator ?? null,
    expected_value: monitor.expectedValue ?? null,
});

/** The settings of an SNMP monitor by the names that the old type used, with any value. */
interface SnmpMonitor {
    readonly hostname?: unknown;
    readonly port?: unknown;
    readonly timeout?: unknown;
    readonly maxretries?: unknown;
    readonly snmpVersion?: unknown;
    readonly snmp_v3_username?: unknown;
    readonly radiusPassword?: unknown;
    readonly snmpOid?: unknown;
    readonly jsonPath?: unknown;
    readonly jsonPathOperator?: unknown;
    readonly expectedValue?: unknown;
}

export const snmpType = () => ({
    check: async (
        monitor: SnmpMonitor,
        beat: Partial<CheckFindings> = {},
        _server?: unknown,
        _context?: unknown,
        signal?: AbortSignal
    ) => {
        const run = prepareCheck(snmpCheck);
        const outcome = await Effect.runPromise(Effect.result(run(snmpColumnsOf(monitor))), { signal });
        if (Result.isFailure(outcome)) {
            throw outcome.failure.cause;
        }
        Object.assign(beat, outcome.success);
    },
});
