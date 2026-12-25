/** What a client gets if a request fails for a reason of the server. The server log says why. */
export const REQUEST_FAILED = "The server could not process the request. See the server log for details.";

export function errorMessage(cause: unknown) {
    return cause instanceof Error ? cause.message : String(cause);
}
