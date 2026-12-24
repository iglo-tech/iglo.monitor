/** The address of a Docker host as the server requests it: `tcp://` means plain HTTP. */
export function dockerURL(address: string): string {
    return address.replaceAll("tcp://", "http://");
}

/** Whether requests to a Docker host use TLS. Only then can a monitor ignore TLS errors. */
export function usesDockerTls(type: string, address: string): boolean {
    return type === "tcp" && URL.parse(dockerURL(address))?.protocol === "https:";
}
