/** Parses a setting that a user wrote as JSON. An error gives the reason without the text of the setting. */
// oxlint-disable-next-line quality/no-unknown-returns -- Every caller expects another shape.
export function parseJsonSetting(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch (error) {
        const reason = error instanceof Error ? error.message.replace(/ "[^]*"/, "") : "invalid JSON";
        // oxlint-disable-next-line preserve-caught-error -- The new error replaces it on purpose, see above.
        throw new SyntaxError(reason);
    }
}
