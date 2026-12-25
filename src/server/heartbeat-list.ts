import * as Effect from "effect/Effect";
import { HeartbeatRepository } from "@/server/repositories/heartbeats";
import type { RecordedBeat, StoredBeat } from "@/server/repositories/heartbeats";

const LENGTH = 100;

/** A heartbeat as the clients know it. */
export const sentBeat = (beat: RecordedBeat | StoredBeat) => ({
    monitorID: beat.monitor_id,
    status: beat.status,
    time: beat.time,
    msg: beat.msg,
    ping: beat.ping,
    important: beat.important,
    duration: beat.duration,
    retries: beat.retries,
    response: beat.response,
});

/** The last heartbeats of a monitor for its bar, the oldest first. */
export const heartbeatList = (monitorID: number | string) =>
    HeartbeatRepository.use((beats) => Effect.map(beats.list(monitorID, LENGTH), (list) => list.map(sentBeat)));
