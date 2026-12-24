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

interface MaintenanceDates {
    dateRange?: Array<unknown>;
    strategy?: string;
}

/** The stored dates of a maintenance that nobody can read, with a message for each. A single window needs both, so there `remove` is null. */
export function findUnreadableDates(
    { dateRange = [], strategy }: MaintenanceDates,
    translate: (key: string, values: Array<string>) => string
) {
    return ["startDateTime", "endDateTime"].flatMap((label, index) => {
        const stored = dateRange[index];
        const isReadable = stored === null || stored === undefined || stored === "" || dayjs(String(stored)).isValid();
        const remove = () => {
            dateRange[index] = null;
        };
        const message = isReadable ? "" : translate("unreadableDate", [translate(label, []), String(stored)]);
        return isReadable ? [] : [{ label, message, remove: strategy === "single" ? null : remove }];
    });
}
