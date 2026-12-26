import * as Result from "effect/Result";

/** Parses a setting that a user wrote as JSON. It throws the reason without the text of the setting. */
// oxlint-disable-next-line quality/no-unknown-returns -- Every caller expects another shape.
export const parseJsonSetting = (text: string): unknown =>
    Result.getOrThrow(
        Result.try({
            try: () => {
                const parsed: unknown = JSON.parse(text);
                return parsed;
            },
            catch: (error) =>
                new SyntaxError(Error.isError(error) ? error.message.replace(/ "[^]*"/, "") : "invalid JSON"),
        })
    );
