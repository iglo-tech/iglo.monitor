import { expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { makeWriteLog, readLogSettings } from "@/server/logger";
import { layerLoggingWith, logModule } from "@/server/services/logging";

const decodeEntry = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ module: Schema.String, level: Schema.String, msg: Schema.String }))
);
test("Effect logs go through the server logger with their module, level, and cause", async () => {
    const write = makeWriteLog(readLogSettings({ IGLO_MONITOR_LOG_FORMAT: "json" }));
    const lines: Array<string> = [];
    using output = spyOn(console, "log").mockImplementation((line: string) => {
        lines.push(line);
    });

    await Effect.gen(function* () {
        yield* Effect.logInfo("one", { two: 2 });
        yield* Effect.logDebug("hidden outside development");
        yield* Effect.logWarning("careful").pipe(Effect.annotateLogs(logModule("clearOldData")));
        yield* Effect.die(new Error("broken")).pipe(Effect.catchCause((cause) => Effect.logError("failed", cause)));
    }).pipe(Effect.provide(layerLoggingWith(write)), Effect.runPromise);

    expect(output).toHaveBeenCalledTimes(3);
    const entries = lines.map((line) => decodeEntry(line));
    expect(entries).toEqual([
        expect.objectContaining({ module: "SERVER", level: "info", msg: 'one {"two":2}' }),
        expect.objectContaining({ module: "CLEAROLDDATA", level: "warn", msg: "careful" }),
        expect.objectContaining({ module: "SERVER", level: "error", msg: expect.stringContaining("Error: broken") }),
    ]);
});
