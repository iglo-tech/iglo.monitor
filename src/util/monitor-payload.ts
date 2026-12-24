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
