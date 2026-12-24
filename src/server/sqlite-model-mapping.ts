import Heartbeat from "@/server/model/heartbeat";
import Maintenance from "@/server/model/maintenance";
import Monitor from "@/server/model/monitor";

// Literal imports are deliberate: Bun must see every model when compiling the executable.
export const SQLITE_MODEL_MAPPING = Object.freeze({
    heartbeat: Heartbeat,
    maintenance: Maintenance,
    monitor: Monitor,
});
