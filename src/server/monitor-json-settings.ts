import { isDeepStrictEqual } from "node:util";
import { CheckError } from "@/server/connection-error";
import type { SavedValue } from "@/server/monitor-record";

/**
 * The settings of a monitor that are stored as JSON text. The application writes them as they should be, but a row can
 * also be imported or changed by hand. Such a setting is named instead of being replaced with a default.
 */

type JsonValue = string | number | boolean | null | Array<JsonValue> | { [name: string]: JsonValue };

type SettingColumn =
    | "accepted_statuscodes_json"
    | "conditions"
    | "kafka_producer_brokers"
    | "kafka_producer_sasl_options"
    | "rabbitmq_nodes";

/** The columns of a monitor with JSON text. */
type StoredSettings = { readonly [Column in SettingColumn]?: SavedValue };

const isRecord = (value: unknown): value is { [name: string]: JsonValue } =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const isTextList = (value: unknown): value is Array<string | number> =>
    Array.isArray(value) && value.every((item) => typeof item === "string" || typeof item === "number");

/** Far more than anybody needs, and far less than what is too deep for the stack when a list of monitors is sent. */
const MAX_CONDITION_LEVELS = 1000;

/** Only a group has a list of conditions of its own. A check ignores entries of an unknown type. */
const isCondition = (value: unknown, levels: number): value is JsonValue =>
    isRecord(value) && (value.type !== "group" || isConditionList(value.children, levels - 1));

const isConditionList = (value: unknown, levels = MAX_CONDITION_LEVELS): value is Array<JsonValue> =>
    levels > 0 && Array.isArray(value) && value.every((item) => isCondition(item, levels));

export type JsonSettingName =
    | "accepted_statuscodes"
    | "conditions"
    | "kafkaProducerBrokers"
    | "kafkaProducerSaslOptions"
    | "rabbitmqNodes";

interface Setting {
    name: JsonSettingName;
    column: SettingColumn;
    label: string;
    isValid: (value: unknown) => value is JsonValue;
    /** What clients read if the value has another shape. */
    shape: string;
    /** The same for a list with wrong entries. */
    entries?: string;
    /** What no value means. Without it, a missing value is as useless as an unreadable one. */
    empty?: JsonValue;
}

const settings: ReadonlyArray<Setting> = [
    {
        name: "accepted_statuscodes",
        column: "accepted_statuscodes_json",
        label: "accepted status codes",
        isValid: isTextList,
        shape: "accepted_statuscodes must be a list",
        entries: "Accepted status codes are not all strings",
    },
    {
        name: "conditions",
        column: "conditions",
        label: "conditions",
        isValid: isConditionList,
        shape: "conditions must be a list of conditions",
        empty: [],
    },
    {
        name: "kafkaProducerBrokers",
        column: "kafka_producer_brokers",
        label: "Kafka brokers",
        isValid: isTextList,
        shape: "kafkaProducerBrokers must be a list",
        entries: "kafkaProducerBrokers are not all strings",
        empty: [],
    },
    {
        name: "kafkaProducerSaslOptions",
        column: "kafka_producer_sasl_options",
        label: "Kafka SASL options",
        isValid: isRecord,
        shape: "kafkaProducerSaslOptions must be an object",
        empty: { mechanism: "None" },
    },
    {
        name: "rabbitmqNodes",
        column: "rabbitmq_nodes",
        label: "RabbitMQ nodes",
        isValid: isTextList,
        shape: "rabbitmqNodes must be a list",
        entries: "rabbitmqNodes are not all strings",
        empty: [],
    },
];

/** The value of stored text: `null` for none, and `undefined` if it is not JSON. */
function parse(stored: unknown) {
    if (stored === null || stored === undefined || stored === "") {
        return { value: null };
    }
    try {
        const value: unknown = JSON.parse(String(stored));
        return { value };
    } catch {
        return { value: undefined };
    }
}

/** The value of a setting, or `undefined` if nobody can read it. */
function read(stored: unknown, { isValid, empty }: Setting) {
    const { value } = parse(stored);
    if (value === null) {
        return empty;
    }
    return isValid(value) ? value : undefined;
}

const unreadable = (monitor: StoredSettings) =>
    settings.filter((setting) => read(monitor[setting.column], setting) === undefined);

/** What clients get. An unreadable setting is `null`, and `unreadableSettings` names it. */
export function describeJsonSettings(monitor: StoredSettings) {
    const names = unreadable(monitor).map(({ name }) => name);
    return {
        value: (name: JsonSettingName) => {
            const setting = settings.find((candidate) => candidate.name === name);
            return (setting && read(monitor[setting.column], setting)) ?? null;
        },
        // Left out of the message to clients if every setting can be read.
        unreadableSettings: names.length > 0 ? names : undefined,
    };
}

interface SentSettings {
    accepted_statuscodes?: unknown;
    conditions?: unknown;
    kafkaProducerBrokers?: unknown;
    kafkaProducerSaslOptions?: unknown;
    rabbitmqNodes?: unknown;
}

/** What is wrong with text that is about to be stored, or null. */
function findProblem(stored: unknown, { isValid, shape, entries = shape, empty }: Setting) {
    const { value } = parse(stored);
    if (value === null && empty !== undefined) {
        return null;
    }
    // Lists of old versions may have numbers, but new ones must not.
    const hasNumbers = Array.isArray(value) && value.some((item) => typeof item === "number");
    if (isValid(value) && !hasNumbers) {
        return null;
    }
    return Array.isArray(value) ? entries : shape;
}

/**
 * Why a monitor cannot be saved, or null. An edit that
 * leaves out a setting keeps it, also if it is unreadable. `previous` is the stored monitor, or null for a new one.
 */
export function findUnsavableSetting(monitor: StoredSettings, sent: SentSettings, previous: StoredSettings | null) {
    for (const setting of settings.filter(({ name }) => previous === null || sent[name] !== undefined)) {
        const { name, column, label } = setting;
        const before = previous ? read(previous[column], setting) : undefined;
        if (previous && before === undefined && (sent[name] ?? null) === null) {
            return `The stored ${label} cannot be read. Edit the monitor and set them again.`;
        }
        // A readable value stays allowed as it is, also if new ones must not look like that.
        const isKept = before !== undefined && isDeepStrictEqual(read(monitor[column], setting), before);
        const problem = monitor[column] === undefined || isKept ? null : findProblem(monitor[column], setting);
        if (problem !== null) {
            return problem;
        }
    }
    return null;
}

const usedByType = new Map<string, ReadonlyArray<JsonSettingName>>([
    ["http", ["accepted_statuscodes"]],
    ["keyword", ["accepted_statuscodes"]],
    ["json-query", ["accepted_statuscodes"]],
    ["steam", ["accepted_statuscodes"]],
    ["websocket-upgrade", ["accepted_statuscodes"]],
    ["kafka-producer", ["kafkaProducerBrokers", "kafkaProducerSaslOptions"]],
    ["rabbitmq", ["rabbitmqNodes"]],
]);

/** Why this monitor cannot be checked: its check would need a setting that nobody can read. */
export function findSettingsError(
    monitor: StoredSettings & { type?: unknown; subtype?: unknown },
    supportsConditions: boolean
) {
    const type = monitor.type === "globalping" ? monitor.subtype : monitor.type;
    const used = new Set<string>(usedByType.get(String(type)) ?? []);
    if (supportsConditions) {
        used.add("conditions");
    }
    const labels = unreadable(monitor).flatMap(({ name, label }) => (used.has(name) ? [label] : []));
    return labels.length === 0
        ? null
        : new CheckError(`Not checked: the stored ${labels.join(" and ")} cannot be read. Edit the monitor.`);
}
