import { usesDockerTls } from "@/util/docker-url";
import type { DockerHostFields } from "@/util/docker-url";

interface MonitorReferences {
    notificationIDList?: object;
    type?: string;
    remote_browser?: number | null;
    docker_host?: number | null;
    ignoreTls?: boolean;
}

/** What `EditMonitor.vue` has. Its own members have no types yet (#119). */
export interface MonitorForm {
    monitor: MonitorReferences;
    $root: { dockerHostList: Array<DockerHostFields> };
}

/**
 * A copy of the monitor to send, without a remote browser or Docker host that its type does not use. The user cannot
 * see such a field, so the server must not refuse the monitor because of it. A Docker monitor whose form does not show
 * "ignore TLS errors" does not keep it either, or it would take effect once its host gets an `https://` address.
 */
export function withoutHiddenFields<Fields extends MonitorReferences>(
    monitor: Fields,
    dockerHosts: Array<DockerHostFields>
): Fields {
    const copy = { ...monitor };
    if (copy.type !== "real-browser") {
        copy.remote_browser = null;
    }
    if (copy.type !== "docker") {
        copy.docker_host = null;
    } else if (!usesDockerTls(copy, dockerHosts)) {
        copy.ignoreTls = false;
    }
    return copy;
}
