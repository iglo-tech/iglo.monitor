import { DOWN, MAINTENANCE, PENDING, UP } from "@/constants";

/** The only results that the owner is told about. The notification services know no others. */
export type AlertStatus = typeof DOWN | typeof UP;

export const isAlertStatus = (status: unknown): status is AlertStatus => status === DOWN || status === UP;

/** Whether the owner is told: a monitor went down, or came back after it was down. */
const isOutageChange = (previous: unknown, status: unknown) =>
    status === DOWN
        ? previous === UP || previous === PENDING || previous === MAINTENANCE
        : previous === DOWN && status === UP;

/** What a new result means after the one before it, which is undefined for the first result of a monitor. */
export function statusChange(previous: { readonly status: unknown } | undefined, status: number) {
    if (previous === undefined) {
        return { isImportant: true, needsAlert: status === DOWN };
    }
    const needsAlert = isOutageChange(previous.status, status);
    const isMaintenanceChange =
        (isAlertStatus(previous.status) && status === MAINTENANCE) ||
        (previous.status === MAINTENANCE && status === UP);
    // The list of events shows a maintenance too, but nobody gets an alert about it.
    return { isImportant: needsAlert || isMaintenanceChange, needsAlert };
}
