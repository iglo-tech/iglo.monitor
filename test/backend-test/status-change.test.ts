import { expect, test } from "bun:test";
import { DOWN, MAINTENANCE, PENDING, UP } from "@/constants";
import { countRetries } from "@/server/services/pushes";
import { statusChange } from "@/server/status-change";

const statuses = [
    { name: "down", status: DOWN },
    { name: "up", status: UP },
    { name: "pending", status: PENDING },
    { name: "maintenance", status: MAINTENANCE },
];

test("the changes that need an alert, and those that only the list of events shows", () => {
    const alerts: Array<string> = [];
    const events: Array<string> = [];
    for (const before of statuses) {
        for (const after of statuses) {
            const { isImportant, needsAlert } = statusChange(before, after.status);
            const change = `${before.name} to ${after.name}`;
            if (needsAlert) {
                alerts.push(change);
            } else if (isImportant) {
                events.push(change);
            }
            expect(isImportant || !needsAlert).toBe(true);
        }
    }
    expect(alerts).toEqual(["down to up", "up to down", "pending to down", "maintenance to down"]);
    expect(events).toEqual(["down to maintenance", "up to maintenance", "maintenance to up"]);
});

test.each(statuses)(
    "the first result is always important, and needs an alert only if it is down ($name)",
    ({ status }) => {
        expect(statusChange(undefined, status)).toEqual({ isImportant: true, needsAlert: status === DOWN });
    }
);

test.each<[string, number, { status: number; retries: number } | undefined, number, number, number]>([
    ["up", UP, undefined, 2, UP, 0],
    ["up after failures", UP, { status: DOWN, retries: 5 }, 2, UP, 0],
    ["the first report is down", DOWN, undefined, 2, PENDING, 1],
    ["the first report is down, without retries", DOWN, undefined, 0, DOWN, 0],
    ["down after up", DOWN, { status: UP, retries: 0 }, 2, PENDING, 1],
    ["down after up, without retries", DOWN, { status: UP, retries: 0 }, 0, DOWN, 0],
    ["the last retry", DOWN, { status: PENDING, retries: 1 }, 2, PENDING, 2],
    ["down after the last retry", DOWN, { status: PENDING, retries: 2 }, 2, DOWN, 3],
    ["still down", DOWN, { status: DOWN, retries: 3 }, 2, DOWN, 4],
    ["still down, after more retries were allowed", DOWN, { status: DOWN, retries: 1 }, 5, DOWN, 2],
    ["down after a maintenance", DOWN, { status: MAINTENANCE, retries: 0 }, 2, DOWN, 1],
])("a push: %s", (_title, status, previous, maxRetries, expected, retries) => {
    expect(countRetries(status, previous, maxRetries)).toEqual({ status: expected, retries });
});
