// @ts-nocheck

import User from "@/server/model/user";
import Tag from "@/server/model/tag";
import RemoteBrowser from "@/server/model/remote_browser";
import Proxy from "@/server/model/proxy";
import Monitor from "@/server/model/monitor";
import Maintenance from "@/server/model/maintenance";
import Heartbeat from "@/server/model/heartbeat";
import DockerHost from "@/server/model/docker_host";
import DomainExpiry from "@/server/model/domain_expiry";
import APIKey from "@/server/model/api_key";
import { registerModel } from "@/server/sqlite-core";

// Literal imports are deliberate: Bun must see every model when compiling the executable.
export const MODEL_REGISTRY = {
    api_key: APIKey,
    domain_expiry: DomainExpiry,
    docker_host: DockerHost,
    heartbeat: Heartbeat,
    maintenance: Maintenance,
    monitor: Monitor,
    proxy: Proxy,
    remote_browser: RemoteBrowser,
    tag: Tag,
    user: User,
};

for (const [table, model] of Object.entries(MODEL_REGISTRY)) {
    registerModel(table, model);
}
