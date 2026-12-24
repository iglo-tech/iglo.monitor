/**
 * Reads the monitor ID that a client sent as a number or as text. SQLite keeps larger integers than JavaScript, so an ID
 * beyond the safe ones would be rounded to the ID of another monitor.
 */
export function readMonitorID(sent: unknown): number {
    const monitorID = typeof sent === "string" && /^[1-9]\d*$/.test(sent) ? Number(sent) : sent;
    if (typeof monitorID !== "number" || !Number.isSafeInteger(monitorID) || monitorID <= 0) {
        throw new Error("Invalid monitor ID.");
    }
    return monitorID;
}
