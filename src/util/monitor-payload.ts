interface MonitorReferences {
    notificationIDList?: object;
    type?: string;
    remote_browser?: number | null;
    docker_host?: number | null;
}

/**
 * A copy of the monitor to send, without a remote browser or Docker host that its type does not use. The user cannot
 * see such a field, so the server must not refuse the monitor because of it.
 */
export function withoutHiddenFields<Fields extends MonitorReferences>(monitor: Fields): Fields {
    const copy = { ...monitor };
    if (copy.type !== "real-browser") {
        copy.remote_browser = null;
    }
    if (copy.type !== "docker") {
        copy.docker_host = null;
    }
    return copy;
}

interface NotificationLists {
    notificationList: Array<{ id: number }>;
    notificationListIsCurrent: boolean;
    seenNotificationIDs: Set<number>;
}

/**
 * A copy of the monitor to send, without notifications that were deleted since the page was opened. One that no list
 * ever had may still send alerts, because the server does not list notifications without an owner.
 */
export function withoutDeletedNotifications<Fields extends MonitorReferences>(
    monitor: Fields,
    { notificationList, notificationListIsCurrent, seenNotificationIDs }: NotificationLists
): Fields {
    if (!notificationListIsCurrent) {
        return monitor;
    }
    const existing = new Set(notificationList.map(({ id }) => id));
    const kept = Object.entries(monitor.notificationIDList ?? {}).filter(
        ([id]) => existing.has(Number(id)) || !seenNotificationIDs.has(Number(id))
    );
    return { ...monitor, notificationIDList: Object.fromEntries(kept) };
}
