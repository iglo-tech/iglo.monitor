/**
 * Makes sure that an error says what went wrong. A client that tries every address of a host can fail with an error
 * without a message, which has the reason of each address inside.
 * @param error What the client failed with
 * @returns The same error, or one with the reasons as its message
 */
export function readableError(error: unknown): Error {
    if (!(error instanceof Error)) {
        return new Error(String(error));
    }
    if (error instanceof AggregateError && error.message === "") {
        const reasons = new Set(error.errors.map((reason) => readableError(reason).message));
        return new Error([...reasons].join("; "), { cause: error });
    }
    return error;
}
