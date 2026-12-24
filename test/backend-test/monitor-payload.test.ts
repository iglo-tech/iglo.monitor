import { describe, expect, test } from "bun:test";
import { withoutDeletedNotifications } from "@/util/monitor-payload";

const [kept, deleted, unlisted] = [1, 2, 3];
const monitor = { name: "web", notificationIDList: { [kept]: true, [deleted]: true, [unlisted]: true } };
const seenNotificationIDs = new Set([kept, deleted]);

const selected = (ids: Array<number>, notificationListIsCurrent: boolean) =>
    Object.keys(
        withoutDeletedNotifications(monitor, {
            notificationList: ids.map((id) => ({ id })),
            notificationListIsCurrent,
            seenNotificationIDs,
        }).notificationIDList
    ).map(Number);

describe("the notifications sent with a monitor", () => {
    test("leave out a deleted one, but not one that no list ever had", () => {
        expect(selected([kept], true)).toEqual([kept, unlisted]);
        expect(selected([], true)).toEqual([unlisted]);
    });

    test("stay complete until the list of this connection arrives", () => {
        expect(selected([kept], false)).toEqual([kept, deleted, unlisted]);
        expect(selected([], false)).toEqual([kept, deleted, unlisted]);
    });

    test("are complete again after the list of another account was replaced", () => {
        expect(selected([9], true)).toEqual([unlisted]);
        expect(selected([kept, deleted], true)).toEqual([kept, deleted, unlisted]);
    });

    test("do not change the form", () => {
        selected([], true);
        expect(monitor.notificationIDList).toEqual({ [kept]: true, [deleted]: true, [unlisted]: true });
    });
});
