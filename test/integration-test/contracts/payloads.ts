import type { Fields } from "./harness";

/** What the Add Monitor form sends for the fields that every monitor type has. */
export function monitorPayload(values: Fields = {}) {
    return {
        type: "http",
        name: "Contract monitor",
        active: true,
        parent: null,
        url: "https://monitored.test/",
        method: "GET",
        interval: 60,
        retryInterval: 60,
        maxretries: 0,
        retryOnlyOnStatusCodeFailure: false,
        notificationIDList: {},
        ignoreTls: false,
        upsideDown: false,
        expiryNotification: false,
        domainExpiryNotification: false,
        maxredirects: 0,
        accepted_statuscodes: ["200-299"],
        saveResponse: false,
        saveErrorResponse: true,
        responseMaxLength: 1024,
        proxyId: null,
        kafkaProducerBrokers: [],
        kafkaProducerSaslOptions: { mechanism: "None" },
        rabbitmqNodes: [],
        conditions: [],
        timeout: 5,
        screenshot_delay: 0,
        ...values,
    };
}

export const manualMaintenance = {
    title: "Contract maintenance",
    description: "",
    active: true,
    strategy: "manual",
    intervalDay: 1,
    timezoneOption: "UTC",
    dateRange: [null, null],
    timeRange: [
        { hours: 10, minutes: 0 },
        { hours: 11, minutes: 0 },
    ],
    weekdays: [],
    daysOfMonth: [],
    durationMinutes: 60,
    cron: "0 10 * * *",
};
