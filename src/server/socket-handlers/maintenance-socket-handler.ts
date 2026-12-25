import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { MaintenanceRepository } from "@/server/repositories/maintenances";
import { Maintenances } from "@/server/services/maintenances";
import { legacyRequest, NoArguments, onRequest, RequestRefused } from "@/server/socket-session";
import type { SessionRuntime } from "@/server/socket-session";

/** Whatever is no ID counts as the ID of nothing. */
const OneMaintenance = Schema.Tuple([Schema.Unknown]);
const Form = Schema.Tuple([Schema.Unknown, Schema.optionalKey(Schema.Unknown)]);

const idOf = (sent: unknown) => (typeof sent === "number" || typeof sent === "string" ? Number(sent) : Number.NaN);
const formID = (form: unknown) => idOf(typeof form === "object" && form !== null && "id" in form ? form.id : undefined);

const done = (msg: string) => ({ msg, msgi18n: true });

interface Server {
    sendMaintenanceList(socket: { userID: number }): Promise<object>;
}

/** The maintenances of an account. */
export function maintenanceSocketHandler(
    socket: Parameters<typeof onRequest>[1],
    runtime: SessionRuntime<Maintenances | MaintenanceRepository>,
    server: Server
): void {
    const sendList = (userID: number) => legacyRequest(() => server.sendMaintenanceList({ userID }));

    onRequest(
        runtime,
        socket,
        { event: "addMaintenance", args: Form, isLastOptional: true, afterReply: sendList },
        (userID, [input, relations = null]) =>
            Effect.map(
                Maintenances.use((maintenances) => maintenances.add(userID, input, relations)),
                (maintenanceID) => ({ ...done("successAdded"), maintenanceID })
            )
    );

    onRequest(
        runtime,
        socket,
        { event: "editMaintenance", args: Form, isLastOptional: true, afterReply: sendList },
        (userID, [input, relations = null]) => {
            const maintenanceID = formID(input);
            return Effect.as(
                Maintenances.use((maintenances) => maintenances.edit(userID, maintenanceID, input, relations)),
                { ...done("Saved."), maintenanceID }
            );
        }
    );

    onRequest(
        runtime,
        socket,
        { event: "addMonitorMaintenance", args: Schema.Tuple([Schema.Unknown, Schema.Unknown]) },
        (userID, [id, monitors]) =>
            Effect.as(
                Maintenances.use((maintenances) => maintenances.replaceMonitors(userID, idOf(id), monitors)),
                done("successAdded")
            )
    );

    onRequest(runtime, socket, { event: "getMaintenance", args: OneMaintenance }, (userID, [id]) =>
        Maintenances.use((maintenances) => maintenances.show(userID, idOf(id))).pipe(
            Effect.map((maintenance) => ({ maintenance })),
            // The page shows this answer in place of its form, so it is translated.
            Effect.catchTag("MaintenanceNotFound", () =>
                Effect.fail(new RequestRefused({ message: "maintenanceNotFound", msgi18n: true }))
            )
        )
    );

    onRequest(runtime, socket, { event: "getMaintenanceList", args: NoArguments }, (userID) =>
        Effect.as(sendList(userID), {})
    );

    onRequest(
        runtime,
        socket,
        { event: "getMonitorMaintenance", args: OneMaintenance },
        Effect.fnUntraced(function* (userID, [sent]) {
            const { id } = yield* Maintenances.use((maintenances) => maintenances.find(userID, idOf(sent)));
            return { monitors: yield* MaintenanceRepository.use((maintenances) => maintenances.monitorsOf(id)) };
        })
    );

    const change =
        (method: "remove" | "pause" | "resume", msg: string) =>
        (userID: number, [id]: typeof OneMaintenance.Type) =>
            Effect.as(
                Maintenances.use((maintenances) => maintenances[method](userID, idOf(id))),
                done(msg)
            );
    onRequest(
        runtime,
        socket,
        { event: "deleteMaintenance", args: OneMaintenance, afterReply: sendList },
        change("remove", "successDeleted")
    );
    onRequest(
        runtime,
        socket,
        { event: "pauseMaintenance", args: OneMaintenance, afterReply: sendList },
        change("pause", "successPaused")
    );
    onRequest(
        runtime,
        socket,
        { event: "resumeMaintenance", args: OneMaintenance, afterReply: sendList },
        change("resume", "successResumed")
    );
}
