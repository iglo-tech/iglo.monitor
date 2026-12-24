import dayjs from "dayjs";

/** What the monitor form shows for the settings that the server can report as unreadable. */
const labels = new Map([
    ["accepted_statuscodes", "Accepted Status Codes"],
    ["conditions", "Conditions"],
    ["kafkaProducerBrokers", "Kafka Brokers"],
    ["kafkaProducerSaslOptions", "Kafka SASL Options"],
    ["rabbitmqNodes", "RabbitMQ Nodes"],
]);

/** The translation key of a setting. */
export const labelOfSetting = (name: string) => labels.get(name) ?? name;

/** The translated names of settings, as one text. */
export const describeSettings = (names: Array<string>, translate: (key: string) => string) =>
    names.map((name) => translate(labelOfSetting(name))).join(", ");

/** A value that the form can show until the user decides. It must not be saved. */
export const emptySetting = (name: string) => (name === "kafkaProducerSaslOptions" ? { mechanism: "None" } : []);

/** The value that a new monitor of this type has. */
export function initialSetting(name: string, { type }: { type?: string; notificationIDList: object }) {
    if (name === "accepted_statuscodes") {
        return [type === "websocket-upgrade" ? "1000" : "200-299"];
    }
    return emptySetting(name);
}

interface MonitorLists {
    type?: string;
    kafkaProducerBrokers: Array<unknown>;
    rabbitmqNodes: Array<unknown>;
}

/** The message for a list that this type of monitor needs and that is empty, or null. */
export function findMissingList({ type, kafkaProducerBrokers, rabbitmqNodes }: MonitorLists) {
    if (type === "kafka-producer" && kafkaProducerBrokers.length === 0) {
        return "kafkaProducerBrokersRequired";
    }
    return type === "rabbitmq" && rabbitmqNodes.length === 0 ? "rabbitmqNodesRequired" : null;
}

const strategies = new Set<unknown>([
    "manual",
    "single",
    "cron",
    "recurring-interval",
    "recurring-weekday",
    "recurring-day-of-month",
]);

interface MaintenanceSchedule {
    dateRange?: Array<unknown>;
    strategy?: unknown;
    timeRange?: Array<unknown> | null;
}

/**
 * What nobody can read in the stored schedule of a maintenance, with a message for each. Only a date can be removed,
 * and only if the strategy works without it. Else `remove` is null, and the user has to set a new value.
 */
export function findUnreadableSchedule(
    { dateRange = [], strategy, timeRange }: MaintenanceSchedule,
    hasUnreadableTimes: boolean,
    translate: (key: string, values: Array<string>) => string
) {
    const problems: Array<{ label: string; message: string; remove: (() => void) | null }> = [];
    if (strategy !== undefined && !strategies.has(strategy)) {
        problems.push({
            label: "Strategy",
            message: translate("unreadableStrategy", [String(strategy)]),
            remove: null,
        });
    }
    if (hasUnreadableTimes && !timeRange && String(strategy).startsWith("recurring-")) {
        problems.push({
            label: "Maintenance Time Window of a Day",
            message: translate("unreadableTimes", []),
            remove: null,
        });
    }
    for (const [index, label] of ["startDateTime", "endDateTime"].entries()) {
        const stored = dateRange[index] ?? "";
        if (stored !== "" && !dayjs(String(stored)).isValid()) {
            const remove = () => {
                dateRange[index] = null;
            };
            problems.push({
                label,
                message: translate("unreadableDate", [translate(label, []), String(stored)]),
                remove: strategy === "single" ? null : remove,
            });
        }
    }
    return problems;
}
