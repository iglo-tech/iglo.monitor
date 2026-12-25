import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { DeliveryError, describeDeliveryError } from "@/server/notification-error";
import { STOPPED } from "@/server/notifications/delivery-failed";
import type { DeliveryFailed } from "@/server/notifications/delivery-failed";
import type { HeartbeatDetails, MonitorDetails } from "@/server/notifications/message";
import { Notifications } from "@/server/notifications/notifications";
import type { Provider } from "@/server/notifications/provider";
import type { StoredValue } from "@/server/services/settings-store";

type Settings = { get(key: string): Promise<StoredValue> };
/** The settings of a notification. Each provider reads its own. */
export interface StoredNotification {
    readonly type?: unknown;
    // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Each provider parses its own settings.
    readonly [setting: string]: unknown;
}
type Send = (
    notification: StoredNotification,
    message: string,
    monitor?: MonitorDetails | null,
    heartbeat?: HeartbeatDetails | null
    // oxlint-disable-next-line quality/no-unknown-returns -- An old provider can return the reply of its service, until #117 has rewritten it.
) => Promise<unknown>;
/** A provider that is not rewritten yet. */
type LegacyProvider = new (
    settings: Settings,
    interruption?: AbortSignal,
    runtime?: Runtime
) => { readonly name: string; readonly send: Send };
type Loader = () => Promise<{ readonly default: LegacyProvider | Provider }>;
type LoadedProvider = { readonly name: string; readonly send: Send };
/** The part of the runtime of the server that sends a message. */
type Runtime = {
    runPromise<A, E>(effect: Effect.Effect<A, E>): Promise<A>;
    runPromiseExit<A, E>(effect: Effect.Effect<A, E, Notifications>): Promise<Exit.Exit<A, E>>;
};

// IMPORTANT: every provider must use a static import() path.
// Template-string dynamic imports cannot be resolved by bun build --compile,
// and fail at runtime with: Cannot find module './notification-providers/....ts' from '/$bunfs/root/server.js'.
const providerLoaders = {
    apprise: () => import("@/server/notifications/providers/apprise"),
    webhook: () => import("@/server/notifications/providers/webhook"),
    bale: () => import("@/server/notifications/providers/bale"),
    Bitrix24: () => import("@/server/notifications/providers/bitrix24"),
    discord: () => import("@/server/notifications/providers/discord"),
    max: () => import("@/server/notifications/providers/max"),
    fluxer: () => import("@/server/notifications/providers/fluxer"),
    GoogleChat: () => import("@/server/notifications/providers/google-chat"),
    gorush: () => import("@/server/notifications/providers/gorush"),
    gotify: () => import("@/server/notifications/providers/gotify"),
    GrafanaOncall: () => import("@/server/notifications/providers/grafana-oncall"),
    HaloPSA: () => import("@/server/notifications/providers/halopsa"),
    HeiiOnCall: () => import("@/server/notifications/providers/heii-oncall"),
    HomeAssistant: () => import("@/server/notifications/providers/home-assistant"),
    Keep: () => import("@/server/notifications/providers/keep"),
    Kook: () => import("@/server/notifications/providers/kook"),
    line: () => import("@/server/notifications/providers/line"),
    matrix: () => import("@/server/notifications/providers/matrix"),
    mattermost: () => import("@/server/notifications/providers/mattermost"),
    nextcloudtalk: () => import("@/server/notifications/providers/nextcloudtalk"),
    nostr: () => import("@/server/notifications/providers/nostr"),
    OneChat: () => import("@/server/notifications/providers/onechat"),
    OneBot: () => import("@/server/notifications/providers/onebot"),
    pumble: () => import("@/server/notifications/providers/pumble"),
    "rocket.chat": () => import("@/server/notifications/providers/rocket-chat"),
    signal: () => import("@/server/notifications/providers/signal"),
    slack: () => import("@/server/notifications/providers/slack"),
    stackfield: () => import("@/server/notifications/providers/stackfield"),
    teams: () => import("@/server/notifications/providers/teams"),
    telegram: () => import("@/server/notifications/providers/telegram"),
    threema: () => import("@/server/notifications/providers/threema"),
    ZohoCliq: () => import("@/server/notifications/providers/zoho-cliq"),
    CallMeBot: () => import("@/server/notifications/providers/call-me-bot"),
    whapi: () => import("@/server/notifications/providers/whapi"),
    evolution: () => import("@/server/notifications/providers/evolution"),
    waha: () => import("@/server/notifications/providers/waha"),
    Whatsapp360messenger: () => import("@/server/notifications/providers/360messenger"),
    Bark: () => import("@/server/notifications/providers/bark"),
    lunasea: () => import("@/server/notifications/providers/lunasea"),
    notifery: () => import("@/server/notifications/providers/notifery"),
    ntfy: () => import("@/server/notifications/providers/ntfy"),
    pushbullet: () => import("@/server/notifications/providers/pushbullet"),
    PushByTechulus: () => import("@/server/notifications/providers/techulus-push"),
    pushover: () => import("@/server/notifications/providers/pushover"),
    pushy: () => import("@/server/notifications/providers/pushy"),
    Webpush: () => import("@/server/notifications/providers/webpush"),
    clicksendsms: () => import("@/server/notifications/providers/clicksendsms"),
    Elks: () => import("@/server/notifications/providers/46elks"),
    Cellsynt: () => import("@/server/notifications/providers/cellsynt"),
    gtxmessaging: () => import("@/server/notifications/providers/gtx-messaging"),
    octopush: () => import("@/server/notifications/providers/octopush"),
    Onesender: () => import("@/server/notifications/providers/onesender"),
    SevenIO: () => import("@/server/notifications/providers/sevenio"),
    SMSEagle: () => import("@/server/notifications/providers/smseagle"),
    SMSPartner: () => import("@/server/notifications/providers/smspartner"),
    telnyx: () => import("@/server/notifications/providers/telnyx"),
    Teltonika: () => import("@/server/notifications/providers/teltonika"),
    twilio: () => import("@/server/notifications/providers/twilio"),
    Brevo: () => import("@/server/notifications/providers/brevo"),
    Resend: () => import("@/server/notifications/providers/resend"),
    SendGrid: () => import("@/server/notifications/providers/send-grid"),
    smtp: () => import("@/server/notifications/providers/smtp"),
    alerta: () => import("@/server/notifications/providers/alerta"),
    AlertNow: () => import("@/server/notifications/providers/alertnow"),
    GoAlert: () => import("@/server/notifications/providers/goalert"),
    Opsgenie: () => import("@/server/notifications/providers/opsgenie"),
    JiraServiceManagement: () => import("@/server/notifications/providers/jira-service-management"),
    PagerDuty: () => import("@/server/notifications/providers/pagerduty"),
    PagerTree: () => import("@/server/notifications/providers/pagertree"),
    SIGNL4: () => import("@/server/notifications/providers/signl4"),
    Splunk: () => import("@/server/notifications/providers/splunk"),
    squadcast: () => import("@/server/notifications/providers/squadcast"),
    GoogleSheets: () => import("@/server/notifications/providers/google-sheets"),
    AliyunSMS: () => import("@/server/notifications/providers/aliyun-sms"),
    egosms: () => import("@/server/notifications/providers/egosms"),
    DingDing: () => import("@/server/notifications/providers/dingding"),
    Feishu: () => import("@/server/notifications/providers/feishu"),
    FlashDuty: () => import("@/server/notifications/providers/flashduty"),
    FreeMobile: () => import("@/server/notifications/providers/freemobile"),
    PushDeer: () => import("@/server/notifications/providers/pushdeer"),
    promosms: () => import("@/server/notifications/providers/promosms"),
    serwersms: () => import("@/server/notifications/providers/serwersms"),
    SMSManager: () => import("@/server/notifications/providers/smsmanager"),
    WeCom: () => import("@/server/notifications/providers/wecom"),
    ServerChan: () => import("@/server/notifications/providers/serverchan"),
    PushPlus: () => import("@/server/notifications/providers/pushplus"),
    SpugPush: () => import("@/server/notifications/providers/spugpush"),
    smsc: () => import("@/server/notifications/providers/smsc"),
    smsir: () => import("@/server/notifications/providers/smsir"),
    WPush: () => import("@/server/notifications/providers/wpush"),
    YZJ: () => import("@/server/notifications/providers/yzj"),
    SMSPlanet: () => import("@/server/notifications/providers/sms-planet"),
    VK: () => import("@/server/notifications/providers/vk"),
    VKTeams: () => import("@/server/notifications/providers/vkteams"),
} satisfies Record<string, Loader>;

const OPTIONAL_NOTIFICATION_PROVIDERS = Object.keys(providerLoaders);

/** The Promise edge of the notification providers. It loads a provider when the first message needs it. */
class NotificationProviderRegistry {
    readonly #loaded = new Map<string, LoadedProvider>();
    readonly #loading = new Map<string, Promise<LoadedProvider>>();

    constructor(
        private readonly settings: Settings,
        private readonly loaders: Record<string, Loader> = providerLoaders,
        private readonly runtime?: Runtime
    ) {}

    get(name: string): Promise<LoadedProvider | null> {
        const loader = this.loaders[name];
        if (!loader) {
            return Promise.resolve(null);
        }
        const loaded = this.#loaded.get(name);
        if (loaded) {
            return Promise.resolve(loaded);
        }
        const current = this.#loading.get(name);
        if (current !== undefined) {
            return current;
        }
        const loading = Promise.resolve()
            .then(loader)
            .then((module) => {
                const provider = this.#adapt(name, module?.default);
                this.#loaded.set(name, provider);
                return provider;
            })
            .finally(() => this.#loading.delete(name));
        this.#loading.set(name, loading);
        return loading;
    }

    #adapt(name: string, provider: LegacyProvider | Provider | undefined): LoadedProvider {
        const loaded = typeof provider === "function" ? new provider(this.settings, undefined, this.runtime) : provider;
        const loadedName = loaded && ("type" in loaded ? loaded.type : loaded.name);
        if (loadedName !== name || typeof loaded?.send !== "function") {
            throw new Error(`Invalid notification provider factory for "${name}": expected name "${name}" and send()`);
        }
        if ("type" in loaded) {
            return {
                name,
                send: (notification, text, monitor = null, heartbeat = null) =>
                    this.#run((service) => service.send(loaded, notification, { text, monitor, heartbeat })),
            };
        }
        if (typeof provider !== "function" || !this.runtime) {
            return loaded;
        }
        return {
            name,
            send: (...message) =>
                this.#run((service) =>
                    service.deliver(
                        name,
                        Effect.tryPromise((interruption) =>
                            new provider(this.settings, interruption, this.runtime).send(...message)
                        )
                    )
                ),
        };
    }

    async #run<A>(
        delivery: (service: Notifications["Service"]) => Effect.Effect<A, DeliveryFailed | Cause.UnknownError>
    ) {
        if (!this.runtime) {
            throw new Error("The notification provider registry has no runtime");
        }
        const exit = await this.runtime.runPromiseExit(
            Notifications.use(delivery).pipe(
                Effect.mapError((error) =>
                    error._tag === "DeliveryFailed"
                        ? // Its text is ready for the owner.
                          Object.assign(new DeliveryError(error.message), { stack: error.stack })
                        : error.cause
                )
            )
        );
        if (Exit.isSuccess(exit)) {
            return exit.value;
        }
        throw Cause.hasInterruptsOnly(exit.cause) ? new DeliveryError(STOPPED) : Cause.squash(exit.cause);
    }

    getLoadedProviders() {
        return [...this.#loaded.keys()];
    }
}

async function sendNotification(
    providerRegistry: Pick<NotificationProviderRegistry, "get">,
    notification: StoredNotification,
    msg: string,
    monitorJSON: MonitorDetails | null = null,
    heartbeatJSON: HeartbeatDetails | null = null
) {
    const provider = await providerRegistry.get(String(notification.type));
    if (!provider) {
        throw new Error("Notification type is not supported");
    }
    try {
        return await provider.send(notification, msg, monitorJSON, heartbeatJSON);
    } catch (error) {
        throw describeDeliveryError(error, {
            notification,
            message: msg,
            monitor: monitorJSON,
            heartbeat: heartbeatJSON,
        });
    }
}

export { NotificationProviderRegistry, OPTIONAL_NOTIFICATION_PROVIDERS, sendNotification };
