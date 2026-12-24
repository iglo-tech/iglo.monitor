export interface DockerHostFields {
    id: number;
    dockerType: string;
    dockerDaemon: string;
}

/** The address of a Docker host as the server requests it: `tcp://` means plain HTTP. */
export function dockerURL(address: string): string {
    return address.replaceAll("tcp://", "http://");
}

/** Whether the Docker host that the monitor uses is reached over TLS. Only then can it ignore TLS errors. */
export function usesDockerTls(
    monitor: { type?: string; docker_host?: number | null },
    dockerHosts: Array<DockerHostFields>
): boolean {
    const host = dockerHosts.find(({ id }) => id === monitor.docker_host);
    return (
        monitor.type === "docker" &&
        host?.dockerType === "tcp" &&
        URL.parse(dockerURL(host.dockerDaemon))?.protocol === "https:"
    );
}
