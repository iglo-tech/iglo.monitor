/** The address of a Docker host as the server requests it: `tcp://` means plain HTTP. */
export function dockerURL(address: string): string {
    return address.replaceAll("tcp://", "http://");
}

/** Whether requests to a Docker host use TLS. Only then can a monitor ignore TLS errors. */
export function usesDockerTls(type: string, address: string): boolean {
    return type === "tcp" && getProtocol(dockerURL(address)) === "https:";
}

function getProtocol(address: string): string | null {
    try {
        return new URL(address).protocol;
    } catch {
        // `URL.parse` needs no exception, but older browsers do not have it.
        return null;
    }
}
