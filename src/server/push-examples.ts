const PUSH_EXAMPLE_TYPES: ReadonlySet<string> = new Set([
    "bash-curl",
    "csharp",
    "go",
    "java",
    "javascript-fetch",
    "php",
    "powershell",
    "python",
    "typescript-fetch",
]);

export function assertPushExampleType(type: unknown): asserts type is string {
    if (typeof type !== "string" || !PUSH_EXAMPLE_TYPES.has(type)) {
        throw new Error("Unknown push example.");
    }
}
