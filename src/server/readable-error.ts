const textOf = (reason: unknown) => {
    if (reason instanceof Error) {
        return reason.message;
    }
    return typeof reason === "string" ? reason : "";
};

/**
 * Makes sure that an error says what went wrong. A client that tries every address of a host can fail with an error
 * without a message, which has the reason of each address inside.
 * @param error What the client failed with
 * @returns The same error, or one with the reasons as its message
 */
export function readableError(error: unknown): Error {
    const reasons = error instanceof AggregateError ? error.errors.map(textOf) : [];
    const message = textOf(error) || [...new Set(reasons.filter(Boolean))].join("; ") || "Unknown error";
    return error instanceof Error && error.message === message ? error : new Error(message, { cause: error });
}
