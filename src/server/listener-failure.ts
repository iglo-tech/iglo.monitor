const MAX_LINE = 500;
const LOCATION = /^\s+at .*?\b(src\/[\w./-]+\.ts:\d+:\d+)\)?$/;

/** The places in our own code. The text of the error comes first in a stack, and can imitate such a line. */
function places({ message, stack = "" }: Error) {
    const start = stack.indexOf(message);
    const rest = start === -1 ? "" : stack.slice(start + message.length);
    // Otherwise the text has changed since the error was made, and the stack still has the old one.
    const lines = rest.startsWith("\n") ? rest.split("\n") : [];
    return lines.flatMap((line) => (line.length <= MAX_LINE ? (LOCATION.exec(line)?.slice(1, 2) ?? []) : []));
}

/** The name that the class of an error has. An error can carry another name, with any text in it. */
function className(cause: Error) {
    const prototype: unknown = Object.getPrototypeOf(cause);
    return prototype instanceof Error ? prototype.name : "Error";
}

/**
 * What the log may say about a failed event: the class of the error and the places in the code. The text of the error
 * can have something in it that the client sent.
 */
export const describeFailure = (cause: unknown) =>
    cause instanceof Error
        ? [`${className(cause)}, its text is hidden.`, ...places(cause).map((place) => `    at ${place}`)].join("\n")
        : "The value that was thrown is hidden.";
