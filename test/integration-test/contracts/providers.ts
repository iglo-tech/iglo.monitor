import type { Fields } from "./harness";
import type { OutboundRequest } from "./outbound-stub";

type Provider = {
    config: Fields;
    /** What the service answers. Without it: 200 with a body that satisfies most providers. */
    answer?: (request: OutboundRequest) => Response;
};

const json =
    (value: unknown, status = 200) =>
    () =>
        Response.json(value, { status });

/**
 * A configuration for every notification provider that sends HTTP requests through the shared client.
 * A bug that shows in the snapshot of a provider is named here: its fix updates that snapshot.
 * A name with a suffix after `/` is a second configuration of the same provider.
 */
const recorded = {
    // Bug #244: the monitor has no name in the down alert, and the up alert is not sent.
    AlertNow: { config: { alertNowWebhookURL: "https://alertnow.test/hook" } },
    AliyunSMS: {
        config: {
            accessKeyId: "key-id",
            secretAccessKey: "secret",
            phonenumber: "10000",
            signName: "sign",
            templateCode: "SMS_1",
            optionalParameters: true,
        },
        answer: json({ Message: "OK" }),
    },
    Bark: {
        config: { apiVersion: "v2", barkEndpoint: "https://bark.test/key", barkGroup: "group", barkSound: "bell" },
    },
    "Bark/v1": { config: { apiVersion: "v1", barkEndpoint: "https://bark.test/key", barkGroup: "group" } },
    // Bug #244: the colours of up and down are swapped.
    Bitrix24: { config: { bitrix24WebhookURL: "https://bitrix.test/rest", bitrix24UserID: "7" } },
    Brevo: {
        config: {
            brevoApiKey: "key",
            brevoFromEmail: "from@mail.test",
            brevoFromName: "Sender",
            brevoToEmail: "to@mail.test",
            brevoCcEmail: "cc@mail.test, cc2@mail.test",
            brevoBccEmail: "bcc@mail.test",
            brevoSubject: "Subject",
        },
        answer: json({}, 201),
    },
    CallMeBot: { config: { callMeBotEndpoint: "https://callmebot.test/send?phone=1" } },
    Cellsynt: {
        config: {
            cellsyntLogin: "login",
            cellsyntPassword: "password",
            cellsyntDestination: "004600000",
            cellsyntOriginator: "sender",
            cellsyntOriginatortype: "alpha",
            cellsyntAllowLongSMS: true,
        },
        answer: () => new Response("OK: 1"),
    },
    // Bug #244: the text does not mention anybody.
    DingDing: {
        config: {
            webHookUrl: "https://dingding.test/send?access_token=token",
            secretKey: "secret",
            mentioning: "specify-mobiles",
            mobileList: ["10000"],
        },
        answer: json({ errmsg: "ok" }),
    },
    Elks: { config: { elksUsername: "user", elksAuthToken: "token", elksFromNumber: "sender", elksToNumber: "+100" } },
    Feishu: { config: { feishuWebHookUrl: "https://feishu.test/hook" } },
    FlashDuty: { config: { flashdutyIntegrationKey: "key", flashdutySeverity: "Warning" } },
    FreeMobile: { config: { freemobileUser: "user", freemobilePass: "pass" } },
    // Bug #243: the body is "[object Object]".
    GoAlert: { config: { goAlertBaseURL: "https://goalert.test", goAlertToken: "token" } },
    GoogleChat: { config: { googleChatWebhookURL: "https://googlechat.test/hook" } },
    GoogleSheets: { config: { googleSheetsWebhookUrl: "https://sheets.test/hook" } },
    GrafanaOncall: { config: { GrafanaOncallURL: "https://oncall.test/hook" } },
    HaloPSA: { config: { halowebhookurl: "https://halo.test/hook", haloUsername: "user", haloPassword: "pass" } },
    HeiiOnCall: { config: { heiiOnCallApiKey: "key", heiiOnCallTriggerId: "trigger" } },
    HomeAssistant: {
        config: {
            homeAssistantUrl: "https://home.test/",
            longLivedAccessToken: "token",
            notificationService: "mobile_app",
        },
    },
    JiraServiceManagement: {
        config: { jsmEmail: "user@mail.test", jsmApiToken: "token", jsmCloudId: "cloud", jsmPriority: 2 },
        answer: json({ id: "alert" }),
    },
    Keep: { config: { webhookURL: "https://keep.test/", webhookAPIKey: "key" } },
    Kook: { config: { kookBotToken: "token", kookGuildID: "guild" } },
    OneBot: {
        config: { httpAddr: "onebot.test", accessToken: "token", msgType: "group", recieverId: "42" },
    },
    OneChat: { config: { accessToken: "token", botId: "bot", recieverId: "receiver" } },
    Onesender: {
        config: {
            onesenderURL: "https://onesender.test/send",
            onesenderToken: "token",
            onesenderReceiver: "100",
            onesenderTypeReceiver: "private",
        },
    },
    Opsgenie: { config: { opsgenieApiKey: "key", opsgeniePriority: 2, opsgenieRegion: "eu" } },
    PagerDuty: {
        config: {
            pagerdutyIntegrationKey: "key",
            pagerdutyIntegrationUrl: "https://pagerduty.test/enqueue",
            pagerdutyPriority: "critical",
            pagerdutyAutoResolve: "resolve",
        },
    },
    PagerTree: {
        config: {
            pagertreeIntegrationUrl: "https://pagertree.test/hook",
            pagertreeUrgency: "high",
            pagertreeAutoResolve: "resolve",
        },
    },
    PushByTechulus: {
        config: {
            pushAPIKey: "key",
            pushTitle: "Title",
            pushChannel: "channel",
            pushSound: "bell",
            pushTimeSensitive: true,
        },
    },
    PushDeer: {
        config: { pushdeerKey: "key", pushdeerServer: "https://pushdeer.test/" },
        answer: json({ content: { result: ['{"success":"ok"}'] } }),
    },
    PushPlus: { config: { pushPlusSendKey: "key" } },
    Resend: {
        config: {
            resendApiKey: "key",
            resendFromEmail: "from@mail.test",
            resendFromName: "Sender",
            resendToEmail: "to@mail.test, to2@mail.test",
            resendSubject: "Subject",
        },
    },
    SendGrid: {
        config: {
            sendgridApiKey: "key",
            sendgridFromEmail: "from@mail.test",
            sendgridToEmail: "to@mail.test",
            sendgridCcEmail: "cc@mail.test",
            sendgridBccEmail: "bcc@mail.test",
            sendgridSubject: "Subject",
        },
    },
    ServerChan: { config: { serverChanSendKey: "key" } },
    SevenIO: { config: { sevenioApiKey: "key", sevenioReceiver: "100", sevenioSender: "sender" } },
    // Bug #244: the external ID is the same for every monitor.
    SIGNL4: { config: { webhookURL: "https://signl4.test/hook" } },
    SMSEagle: {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleApiType: "smseagle-apiv2",
            smseagleMsgType: "smseagle-sms",
            smseagleRecipientTo: "100,200",
            smseagleRecipientContact: "1",
            smseagleRecipientGroup: "2",
            smseagleEncoding: true,
            smseaglePriority: 1,
        },
        answer: json([{ status: "queued" }]),
    },
    "SMSEagle/v1": {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleApiType: "smseagle-apiv1",
            smseagleRecipientType: "smseagle-to",
            smseagleRecipient: "100",
            smseagleMsgType: "smseagle-tts-advanced",
        },
        answer: () => new Response("OK"),
    },
    // Bug #244: the gateway is "undefined".
    SMSManager: { config: { smsmanagerApiKey: "key", numbers: "100", messageType: "economy" } },
    SMSPartner: {
        config: { smspartnerApikey: "key", smspartnerPhoneNumber: "100", smspartnerSenderName: "sender" },
    },
    // Bug #243: the body is "[object Object]".
    SMSPlanet: {
        config: { smsplanetApiToken: "token", smsplanetPhoneNumbers: "100", smsplanetSenderName: "sender" },
        answer: json({ messageId: 1 }),
    },
    Splunk: {
        config: {
            splunkRestURL: "https://splunk.test/key",
            pagerdutyIntegrationKey: "key",
            splunkSeverity: "CRITICAL",
            splunkAutoResolve: "RECOVERY",
        },
    },
    SpugPush: { config: { templateKey: "key" } },
    Teltonika: {
        config: {
            teltonikaUrl: "https://teltonika.test/ignored",
            teltonikaUsername: "user",
            teltonikaPassword: "pass",
            teltonikaModem: "1-1",
            teltonikaPhoneNumber: "+100",
            teltonikaUnsafeTls: true,
        },
        answer: json({ success: true, data: { token: "issued" } }),
    },
    VK: {
        config: { vkAccessToken: "token", vkPeerId: "42", vkApiVersion: "5.199", vkDontParseLinks: true },
        answer: json({ response: 1 }),
    },
    VKTeams: {
        config: {
            vkteamsBaseUrl: "https://vkteams.test",
            vkteamsBotToken: "token",
            vkteamsChatId: "chat",
        },
    },
    WPush: { config: { wpushAPIkey: "key", wpushChannel: "wechat" }, answer: json({ code: 0 }) },
    WeCom: { config: { weComBotKey: "key", weComMentionedMobileList: "100,200" } },
    Whatsapp360messenger: {
        config: {
            Whatsapp360messengerAuthToken: "token",
            Whatsapp360messengerRecipient: "100",
            Whatsapp360messengerGroupIds: ["group"],
        },
    },
    YZJ: { config: { yzjWebHookUrl: "https://yzj.test/hook", yzjToken: "token" } },
    ZohoCliq: { config: { webhookUrl: "https://cliq.test/hook" } },
    alerta: {
        config: {
            alertaApiEndpoint: "https://alerta.test/alert",
            alertaApiKey: "key",
            alertaEnvironment: "Production",
            alertaAlertState: "critical",
            alertaRecoverState: "cleared",
        },
    },
    bale: { config: { baleBotToken: "token", baleChatID: "chat" } },
    clicksendsms: {
        config: {
            clicksendsmsLogin: "login",
            clicksendsmsPassword: "password",
            clicksendsmsToNumber: "100",
            clicksendsmsSenderName: "sender",
        },
        answer: json({ data: { messages: [{ status: "SUCCESS" }] } }),
    },
    discord: {
        config: {
            discordWebhookUrl: "https://discord.test/hook",
            discordUsername: "Monitor",
            discordPrefixMessage: "@here",
            discordChannelType: "postToThread",
            threadId: "42",
            discordSuppressNotifications: true,
        },
    },
    "discord/template": {
        config: {
            discordWebhookUrl: "https://discord.test/hook",
            discordMessageFormat: "custom",
            discordUseMessageTemplate: true,
            discordMessageTemplate: "{{ name }} is {{ status }}: {{ msg }}",
        },
    },
    egosms: {
        config: {
            egosmsUsername: "user",
            egosmsPassword: "pass",
            egosmsSender: "sender",
            egosmsPhoneNumber: "100",
        },
    },
    evolution: {
        config: {
            evolutionApiUrl: "https://evolution.test/",
            evolutionAuthToken: "token",
            evolutionInstanceName: "instance",
            evolutionRecipient: "100",
        },
    },
    // Bug #242: the times are off by the offset of the server, which runs in Asia/Tokyo here.
    fluxer: { config: { fluxerWebhookUrl: "https://fluxer.test/hook", fluxerUsername: "Monitor" } },
    gorush: {
        config: {
            gorushServerURL: "https://gorush.test",
            gorushDeviceToken: "token",
            gorushPlatform: "ios",
            gorushPriority: "high",
            gorushRetry: 2,
            gorushTitle: "Title",
            gorushTopic: "topic",
        },
    },
    gotify: {
        config: { gotifyserverurl: "https://gotify.test/", gotifyapplicationToken: "token", gotifyPriority: 5 },
    },
    gtxmessaging: { config: { gtxMessagingApiKey: "key", gtxMessagingFrom: "sender", gtxMessagingTo: "100" } },
    line: { config: { lineChannelAccessToken: "token", lineUserID: "user" } },
    lunasea: { config: { lunaseaTarget: "user", lunaseaUserID: "user", lunaseaDevice: "device" } },
    matrix: {
        config: { homeserverUrl: "https://matrix.test", internalRoomId: "!room:matrix.test", accessToken: "token" },
    },
    mattermost: {
        config: {
            mattermostWebhookUrl: "https://mattermost.test/hook",
            mattermostusername: "Monitor",
            mattermostchannel: "Alerts",
            mattermosticonemo: ":up: :down:",
            mattermosticonurl: "https://icon.test/icon.png",
        },
    },
    max: { config: { maxApiUrl: "https://max.test", maxBotToken: "token", maxChatID: "chat" } },
    nextcloudtalk: {
        config: {
            host: "https://nextcloud.test",
            conversationToken: "conversation",
            botSecret: "secret",
            sendSilentUp: true,
        },
        answer: json({}, 201),
    },
    notifery: { config: { notiferyApiKey: "key", notiferyGroup: "group", notiferyTitle: "Title" } },
    ntfy: {
        config: {
            ntfyserverurl: "https://ntfy.test",
            ntfytopic: "topic",
            ntfyPriority: 4,
            ntfyPriorityDown: 5,
            ntfyAuthenticationMethod: "usernamePassword",
            ntfyusername: "user",
            ntfypassword: "pass",
            ntfyIcon: "https://icon.test/icon.png",
            ntfyCall: "yes",
        },
    },
    octopush: {
        config: {
            octopushVersion: "2",
            octopushAPIKey: "key",
            octopushLogin: "login",
            octopushPhoneNumber: "+100",
            octopushSMSType: "sms_premium",
            octopushSenderName: "sender",
        },
    },
    "octopush/v1": {
        config: {
            octopushVersion: "1",
            octopushDMLogin: "login",
            octopushDMAPIKey: "key",
            octopushDMPhoneNumber: "100",
            octopushDMSenderName: "sender",
            octopushDMSMSType: "sms_premium",
        },
        answer: json({ error_code: "000" }),
    },
    promosms: {
        config: {
            promosmsLogin: "login",
            promosmsPassword: "password",
            promosmsPhoneNumber: "100",
            promosmsSMSType: "1",
            promosmsSenderName: "sender",
        },
        answer: json({ response: { status: 0 } }),
    },
    pumble: { config: { webhookURL: "https://pumble.test/hook" } },
    pushbullet: { config: { pushbulletAccessToken: "token" } },
    pushover: {
        config: {
            pushoveruserkey: "user",
            pushoverapptoken: "token",
            pushoversounds: "siren",
            pushoversounds_up: "magic",
            pushoverpriority: "1",
            pushovertitle: "Title",
            pushoverdevice: "device",
            pushoverttl: "60",
        },
    },
    pushy: { config: { pushyAPIKey: "key", pushyToken: "token" } },
    "rocket.chat": {
        config: {
            rocketwebhookURL: "https://rocket.test/hook",
            rocketchannel: "#alerts",
            rocketusername: "Monitor",
            rocketiconemo: ":up:",
        },
    },
    serwersms: {
        config: {
            serwersmsUsername: "user",
            serwersmsPassword: "pass",
            serwersmsRecipientType: "phone",
            serwersmsPhoneNumber: "100",
            serwersmsSenderName: "sender",
        },
    },
    signal: {
        config: { signalURL: "https://signal.test/v2/send", signalNumber: "+100", signalRecipients: "+200, +300" },
    },
    slack: {
        config: {
            slackwebhookURL: "https://slack.test/hook",
            slackchannel: "#alerts",
            slackusername: "Monitor",
            slackiconemo: ":up:",
            slackrichmessage: true,
            slackchannelnotify: true,
            slackIncludeGroupName: true,
        },
    },
    smsc: {
        config: {
            smscLogin: "login",
            smscPassword: "password",
            smscToNumber: "100",
            smscSenderName: "sender",
            smscTranslit: "0",
        },
        answer: json({ id: 1 }),
    },
    // Bug #239: a failed request counts as delivered. See "a refused request" in providers.test.ts.
    smsir: { config: { smsirApiKey: "key", smsirNumber: "09123456789", smsirTemplate: "42" } },
    squadcast: { config: { squadcastWebhookURL: "https://squadcast.test/hook" } },
    stackfield: { config: { stackfieldwebhookURL: "https://stackfield.test/hook" } },
    teams: { config: { webhookUrl: "https://teams.test/hook", teamsEnableTags: true } },
    telegram: {
        config: {
            telegramBotToken: "token",
            telegramChatID: "chat",
            telegramServerUrl: "https://telegram.test",
            telegramMessageThreadID: "42",
            telegramSendSilently: true,
            telegramProtectContent: true,
        },
    },
    telnyx: {
        config: {
            telnyxApiKey: "key",
            telnyxMessagingProfileId: "profile",
            telnyxPhoneNumber: "+100",
            telnyxToNumber: "+200",
        },
    },
    threema: {
        config: {
            threemaSenderIdentity: "*SENDER1",
            threemaSecret: "secret",
            threemaRecipient: "RECIPIEN",
            threemaRecipientType: "identity",
        },
    },
    twilio: {
        config: {
            twilioAccountSID: "sid",
            twilioApiKey: "key",
            twilioAuthToken: "token",
            twilioFromNumber: "+100",
            twilioToNumber: "+200",
            twilioMessagingServiceSID: "service",
        },
    },
    waha: {
        config: { wahaApiUrl: "https://waha.test/", wahaApiKey: "key", wahaSession: "default", wahaChatId: "100" },
    },
    webhook: { config: { webhookURL: "https://webhook.test/hook", webhookContentType: "json" } },
    "webhook/form": {
        config: {
            webhookURL: "https://webhook.test/hook",
            webhookContentType: "form-data",
            webhookAdditionalHeaders: '{"x-contract": "yes"}',
        },
    },
    "webhook/template": {
        config: {
            webhookURL: "https://webhook.test/hook",
            httpMethod: "put",
            webhookContentType: "custom",
            webhookCustomBody: '{"name": "{{ monitorJSON.name }}", "status": "{{ status }}", "msg": "{{ msg }}"}',
        },
    },
    whapi: { config: { whapiApiUrl: "https://whapi.test/", whapiAuthToken: "token", whapiRecipient: "100" } },
} satisfies Record<string, Provider>;

export const httpProviders = new Map<string, Provider>(Object.entries(recorded));

/** Providers that do not use the shared HTTP client. Each has its own test. */
export const otherProviders = ["Webpush", "apprise", "nostr", "smtp"];
