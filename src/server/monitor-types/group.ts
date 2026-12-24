// @ts-nocheck

import { checkError } from "@/server/connection-error";
import { UP, PENDING, DOWN } from "@/constants";
import { MonitorType } from "@/server/monitor-types/monitor-type";
import Monitor from "@/server/model/monitor";

class GroupMonitorType extends MonitorType {
    name = "group";
    allowCustomStatus = true;

    /**
     * @inheritdoc
     */
    async check(monitor, heartbeat, _server, heartbeatData) {
        const children = await Monitor.getChildren(monitor.id, heartbeatData.store);

        if (children.length === 0) {
            // Set status pending if group is empty
            heartbeat.status = PENDING;
            heartbeat.msg = "Group empty";
            return;
        }

        let worstStatus = UP;
        const downChildren = [];
        const pendingChildren = [];

        for (const child of children) {
            if (!child.active) {
                // Ignore inactive (=paused) children
                continue;
            }

            const label = child.name || `#${child.id}`;
            const lastBeat = await Monitor.getPreviousHeartbeat(heartbeatData.store, child.id);

            if (!lastBeat) {
                if (worstStatus === UP) {
                    worstStatus = PENDING;
                }
                pendingChildren.push(label);
                continue;
            }

            if (lastBeat.status === DOWN) {
                worstStatus = DOWN;
                downChildren.push(label);
            } else if (lastBeat.status === PENDING) {
                if (worstStatus !== DOWN) {
                    worstStatus = PENDING;
                }
                pendingChildren.push(label);
            }
        }

        if (worstStatus === UP) {
            heartbeat.status = UP;
            heartbeat.msg = "All children up and running";
            return;
        }

        if (worstStatus === PENDING) {
            heartbeat.status = PENDING;
            heartbeat.msg = `Pending child monitors: ${pendingChildren.join(", ")}`;
            return;
        }

        const down = downChildren.join(", ");

        // Throw to leverage the generic retry handling and notification flow
        throw pendingChildren.length > 0
            ? checkError`Child monitors down: ${down}; pending: ${pendingChildren.join(", ")}`
            : checkError`Child monitors down: ${down}`;
    }
}

export { GroupMonitorType };
