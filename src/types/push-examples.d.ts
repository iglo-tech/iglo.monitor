/** The push examples are imported as text. */
declare module "@/server/assets/push-examples/*" {
    const content: string;
    export default content;
}

// These two are found as modules, so the pattern above does not reach them.
declare module "@/server/assets/push-examples/javascript-fetch/index.ts" {
    const content: string;
    export default content;
}

declare module "@/server/assets/push-examples/typescript-fetch/index.ts" {
    const content: string;
    export default content;
}
