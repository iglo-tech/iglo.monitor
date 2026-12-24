import bashCurl from "@/server/assets/push-examples/bash-curl/index.sh" with { type: "text" };
import csharp from "@/server/assets/push-examples/csharp/index.cs" with { type: "text" };
import go from "@/server/assets/push-examples/go/index.go" with { type: "text" };
import java from "@/server/assets/push-examples/java/index.java" with { type: "text" };
import javascriptFetch from "@/server/assets/push-examples/javascript-fetch/index.ts" with { type: "text" };
import php from "@/server/assets/push-examples/php/index.php" with { type: "text" };
import powershell from "@/server/assets/push-examples/powershell/index.ps1" with { type: "text" };
import python from "@/server/assets/push-examples/python/index.py" with { type: "text" };
import typescriptFetch from "@/server/assets/push-examples/typescript-fetch/index.ts" with { type: "text" };

// Text imports put the examples into the compiled binary, and a request can never name another file.
const PUSH_EXAMPLES: ReadonlyMap<unknown, string> = new Map([
    ["bash-curl", bashCurl],
    ["csharp", csharp],
    ["go", go],
    ["java", java],
    ["javascript-fetch", javascriptFetch],
    ["php", php],
    ["powershell", powershell],
    ["python", python],
    ["typescript-fetch", typescriptFetch],
]);

export const pushExampleTypes = () => [...PUSH_EXAMPLES.keys()];

export function getPushExample(type: unknown) {
    const content = PUSH_EXAMPLES.get(type);
    if (content === undefined) {
        throw new Error("Unknown push example.");
    }
    return content;
}
