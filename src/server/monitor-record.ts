import type { expectedMonitorColumns } from "@/db/schema/expected-schema";
import type { NewBeat } from "@/server/repositories/heartbeats";

export type MonitorColumn = (typeof expectedMonitorColumns)[number];
export type StoredValue = string | number | Uint8Array | null;

/** A row of `monitor`. Only the ID is certain, because an imported database can hold anything in the other columns. */
export type StoredMonitor = { readonly id: number } & {
    readonly [Column in Exclude<MonitorColumn, "id">]: StoredValue;
};

/** SQLite stores a boolean as a number. */
export type SavedValue = StoredValue | boolean;

/** Columns of a monitor that is about to be saved, or a stored monitor. The values may not make sense. */
export type MonitorValues = { readonly [Column in MonitorColumn]?: SavedValue };

type MonitorFlag =
    | "active"
    | "cache_bust"
    | "domain_expiry_notification"
    | "expiry_notification"
    | "gamedig_given_port_only"
    | "grpc_enable_tls"
    | "ignore_tls"
    | "invert_keyword"
    | "kafka_producer_allow_auto_topic_creation"
    | "kafka_producer_ssl"
    | "ping_numeric"
    | "retry_only_on_status_code_failure"
    | "save_error_response"
    | "save_response"
    | "upside_down"
    | "ws_ignore_sec_websocket_accept_header";

/** The settings that mean the same for every type. */
interface CommonSettings extends Record<MonitorFlag, boolean> {
    name: string | null;
    type: string;
    user_id: number | null;
    /** Seconds, like the other times. */
    interval: number;
    retry_interval: number;
    timeout: number;
    maxretries: number;
    maxredirects: number;
    response_max_length: number;
    port: number | null;
    /** As stored. A running monitor gets another one when a proxy is changed for all monitors. */
    proxy_id: unknown;
}

/**
 * A monitor that can be checked. Its flags are read and its numbers are in range. The other columns are as stored: a
 * type reads those that it needs.
 */
export type PlainMonitor = Omit<StoredMonitor, keyof CommonSettings> & Readonly<CommonSettings>;

/** The result of a check or a push, before it is stored. */
export interface PlainBeat extends NewBeat {
    readonly monitor_id: number;
}

/** The part of a beat that the check of a type decides. */
export type CheckFindings = Pick<PlainBeat, "status" | "msg" | "ping" | "response">;
