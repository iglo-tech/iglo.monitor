export function errorMessage(cause: unknown) {
    return cause instanceof Error ? cause.message : String(cause);
}
