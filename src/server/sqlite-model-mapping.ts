import DomainExpiry from "@/server/model/domain_expiry";
import Heartbeat from "@/server/model/heartbeat";
import Maintenance from "@/server/model/maintenance";
import Monitor from "@/server/model/monitor";
import Proxy from "@/server/model/proxy";
import User from "@/server/model/user";

// Literal imports are deliberate: Bun must see every model when compiling the executable.
export const SQLITE_MODEL_MAPPING = Object.freeze({
    domain_expiry: DomainExpiry,
    heartbeat: Heartbeat,
    maintenance: Maintenance,
    monitor: Monitor,
    proxy: Proxy,
    user: User,
});
