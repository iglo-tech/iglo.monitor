import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RepositoryRuntime } from "@/server/app-runtime";
import type { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { sendNotificationList } from "@/server/client";
import { readForm } from "@/server/client-form";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { describeFailure } from "@/server/listener-failure";
import { SentID } from "@/server/monitor-id";
import { Notification, toNotificationInput } from "@/server/notification";
import type { NotificationProviderRegistry } from "@/server/notification-provider-registry";
import { VapidKeys } from "@/server/notifications/vapid-keys";
import { NotificationRepository } from "@/server/repositories/notifications";
import { legacyRequest, NoArguments, onRequest } from "@/server/socket-session";
import type { SessionRuntime } from "@/server/socket-session";

const NotificationArguments = Schema.Tuple([Schema.Unknown, SentID]);
const FormArgument = Schema.Tuple([Schema.Unknown]);
const IDArgument = Schema.Tuple([SentID]);

/** The notifications of an account, and what their form needs from the server. */
export function notificationSocketHandler(
    socket: Parameters<typeof onRequest>[1],
    runtime: RepositoryRuntime & SessionRuntime<NotificationRepository | VapidKeys>,
    io: Pick<BunRealtimeAdapter, "to">,
    server: Pick<IgloMonitorServer, "sendMonitorList">,
    providers: NotificationProviderRegistry
): void {
    const sendList = (userID: number) => sendNotificationList(io, userID);

    onRequest(
        runtime,
        socket,
        { event: "addNotification", args: NotificationArguments },
        Effect.fnUntraced(function* (userID, [sent, notificationID]) {
            const form: Parameters<typeof toNotificationInput>[0] & { readonly applyExisting?: unknown } =
                yield* readForm(sent);
            const input = yield* legacyRequest(() => toNotificationInput(form));
            const applyExisting = Boolean(form.applyExisting);
            const id = yield* NotificationRepository.use((notifications) =>
                notificationID
                    ? notifications.change(notificationID, input, applyExisting, userID)
                    : notifications.add(input, applyExisting, userID)
            );
            yield* sendList(userID);
            if (applyExisting) {
                yield* legacyRequest(() => server.sendMonitorList({ userID }));
            }
            return { msg: "Saved.", msgi18n: true, id };
        })
    );

    onRequest(
        runtime,
        socket,
        { event: "deleteNotification", args: IDArgument },
        Effect.fnUntraced(function* (userID, [notificationID]) {
            yield* NotificationRepository.use((notifications) => notifications.delete(notificationID, userID));
            yield* sendList(userID);
            return { msg: "successDeleted", msgi18n: true };
        })
    );

    onRequest(
        runtime,
        socket,
        { event: "testNotification", args: FormArgument },
        Effect.fnUntraced(function* (_userID, [sent]) {
            const form: { readonly name?: unknown } = yield* readForm(sent);
            const msg = yield* legacyRequest(() =>
                Notification.send(providers, form, `${String(form.name)} Testing`)
            ).pipe(Effect.tapError(({ cause }) => Effect.logError(describeFailure(cause))));
            return { msg };
        })
    );

    onRequest(
        runtime,
        socket,
        {
            event: "checkApprise",
            args: NoArguments,
            answer: ({ isInstalled }: { readonly isInstalled: boolean }) => isInstalled,
            refusal: () => false,
        },
        () =>
            Effect.map(
                legacyRequest(() => Notification.checkApprise()),
                (isInstalled) => ({ isInstalled })
            )
    );

    onRequest(runtime, socket, { event: "getWebpushVapidPublicKey", args: NoArguments }, () =>
        Effect.map(
            VapidKeys.use((keys) => keys.publicKey),
            (msg) => ({ msg })
        )
    );
}
