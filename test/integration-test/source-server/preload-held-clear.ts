import fs from "node:fs";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Heartbeats } from "@/server/services/heartbeats";

/** Holds back a clearing, whose monitors have stopped by then, for as long as the file in TEST_HOLD exists. */
const held = Effect.promise(async () => {
    console.log("The clearing starts");
    while (fs.existsSync(process.env.TEST_HOLD ?? "")) {
        await Bun.sleep(10);
    }
});

const heldLayer = Layer.effect(
    Heartbeats,
    Effect.map(Heartbeats, (heartbeats) => ({
        ...heartbeats,
        clearMonitor: (userID: number | null, monitorID: number) =>
            Effect.andThen(held, heartbeats.clearMonitor(userID, monitorID)),
        clearAll: (userID: number | null) => Effect.andThen(held, heartbeats.clearAll(userID)),
    }))
).pipe(Layer.provide(Heartbeats.layer));
Reflect.set(Heartbeats, "layer", heldLayer);
