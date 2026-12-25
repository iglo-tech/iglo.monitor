import { alertDetails } from "@/server/alert-details";
import type { AlertHeartbeat, AlertMonitor, AlertServer } from "@/server/alert-details";
import Monitor from "@/server/model/monitor";
import type { BeatModel } from "@/server/services/monitor-results";
import type { LegacyPushes, PushMonitor } from "@/server/services/pushes";
import type { SQLiteStore } from "@/server/sqlite-store";

type Beat = BeatModel & AlertHeartbeat;
type Pushed = PushMonitor & AlertMonitor;

interface PushStore extends Pick<SQLiteStore, "getAll"> {
    createModel(table: "heartbeat"): Beat;
    findOne(table: "monitor", where: string, parameters: ReadonlyArray<unknown>): Promise<Pushed | null>;
}

/** The parts of a push that the models provide. */
export const pushModels = (store: PushStore, serverOf: () => AlertServer): LegacyPushes<Pushed, Beat> => ({
    findActive: (monitorID) => store.findOne("monitor", " id = ? AND active = 1 ", [monitorID]),
    isUnderMaintenance: (monitorID) => Monitor.isUnderMaintenance(store, monitorID, serverOf()),
    newBeat: () => store.createModel("heartbeat"),
    details: (monitor, model) => alertDetails(serverOf(), store, monitor, model),
});
