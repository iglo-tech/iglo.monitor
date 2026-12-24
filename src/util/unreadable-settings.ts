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
