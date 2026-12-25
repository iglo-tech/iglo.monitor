import Heartbeat from "@/server/model/heartbeat";
import Monitor from "@/server/model/monitor";

// Literal imports are deliberate: Bun must see every model when compiling the executable.
export const SQLITE_MODEL_MAPPING = Object.freeze({
    heartbeat: Heartbeat,
    monitor: Monitor,
});
