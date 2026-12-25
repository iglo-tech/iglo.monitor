import { formSettings } from "./provider-forms";
import type { Fields, Json } from "./harness";
import type { OutboundRequest } from "./outbound-stub";

type Provider = {
    config: Fields;
    /** What the service answers. Without it: 200 with a body that satisfies most providers. */
    answer?: (request: OutboundRequest) => Response;
    /** It sends several requests at the same time. */
    isParallel?: boolean;
};

const json =
    (value: unknown, status = 200) =>
    () =>
        Response.json(value, { status });

/** Shows the values that have a stand-in without a monitor, and some that are empty then. */
const template =
    "{{ name }} ({{ hostnameOrURL }}) is {{ status }}: {{ msg }} [{{ monitorJSON.type }} {{ heartbeatJSON.status }}]";

/**
 * A configuration for every notification provider that sends HTTP requests through the shared client.
 * A bug that shows in the snapshot of a provider is named here: its fix updates that snapshot.
 * A name with a suffix after `/` is another configuration of the same provider. `minimal` leaves out what the form
 * does not require.
 */
/** Answers for settings of the form that need another answer than the first configuration. */
const formAnswers = new Map<string, Pick<Provider, "answer">>([["SMSEagle", { answer: () => new Response("OK") }]]);

const recorded = {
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
        answer: json({ Code: "OK", Message: "OK" }),
    },
    "AliyunSMS/minimal": {
        config: {
            accessKeyId: "key-id",
            secretAccessKey: "secret",
            phonenumber: "10000",
            signName: "sign",
            templateCode: "SMS_1",
        },
        answer: json({ Code: "OK", Message: "OK" }),
    },
    Bark: {
        config: { apiVersion: "v2", barkEndpoint: "https://bark.test/key", barkGroup: "group", barkSound: "bell" },
    },
    "Bark/v2-minimal": { config: { apiVersion: "v2", barkEndpoint: "https://bark.test/key" } },
    "Bark/v1": { config: { apiVersion: "v1", barkEndpoint: "https://bark.test/key", barkGroup: "group" } },
    "Bark/minimal": { config: { barkEndpoint: "https://bark.test/key/" } },
    "Bark/no-version": { config: { apiVersion: null, barkEndpoint: "https://bark.test/key" } },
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
    "Brevo/minimal": {
        config: { brevoApiKey: "key", brevoFromEmail: "from@mail.test", brevoToEmail: "to@mail.test" },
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
    "Cellsynt/minimal": {
        config: {
            cellsyntLogin: "login",
            cellsyntPassword: "password",
            cellsyntDestination: "004600000",
            cellsyntOriginator: 46_700,
            cellsyntOriginatortype: "numeric",
        },
        answer: () => new Response("OK: 1"),
    },
    DingDing: {
        config: {
            webHookUrl: "https://dingding.test/send?access_token=token",
            secretKey: "secret",
            mentioning: "specify-mobiles",
            mobileList: ["10000"],
        },
        answer: json({ errmsg: "ok" }),
    },
    "DingDing/everyone": {
        config: {
            webHookUrl: "https://dingding.test/send?access_token=token",
            secretKey: "secret",
            mentioning: "everyone",
        },
        answer: json({ errmsg: "ok" }),
    },
    "DingDing/users": {
        config: {
            webHookUrl: "https://dingding.test/send?access_token=token",
            secretKey: "secret",
            mentioning: "specify-users",
            userList: ["user-1", "user-2"],
        },
        answer: json({ errmsg: "ok" }),
    },
    "DingDing/no-users": {
        config: {
            webHookUrl: "https://dingding.test/send?access_token=token",
            secretKey: "secret",
            mentioning: "specify-users",
        },
        answer: json({ errmsg: "ok" }),
    },
    Elks: { config: { elksUsername: "user", elksAuthToken: "token", elksFromNumber: "sender", elksToNumber: "+100" } },
    Feishu: { config: { feishuWebHookUrl: "https://feishu.test/hook" } },
    FlashDuty: { config: { flashdutyIntegrationKey: "key", flashdutySeverity: "Warning" } },
    "FlashDuty/address": {
        config: { flashdutyIntegrationKey: "https://flashduty.test/hook", flashdutySeverity: "Critical" },
    },
    FreeMobile: { config: { freemobileUser: "user", freemobilePass: "pass" } },
    GoAlert: { config: { goAlertBaseURL: "https://goalert.test", goAlertToken: "token" } },
    GoogleChat: { config: { googleChatWebhookURL: "https://googlechat.test/hook" } },
    "GoogleChat/template": {
        config: {
            googleChatWebhookURL: "https://googlechat.test/hook",
            googleChatMaxRetries: 3,
            googleChatUseTemplate: true,
            googleChatTemplate: template,
        },
    },
    "GoogleChat/empty-template": {
        config: {
            googleChatWebhookURL: "https://googlechat.test/hook",
            googleChatUseTemplate: true,
            googleChatTemplate: "",
        },
    },
    "GoogleChat/unused-template": {
        config: {
            googleChatWebhookURL: "https://googlechat.test/hook",
            googleChatUseTemplate: false,
            googleChatTemplate: template,
        },
    },
    GoogleSheets: { config: { googleSheetsWebhookUrl: "https://sheets.test/hook" } },
    GrafanaOncall: { config: { GrafanaOncallURL: "https://oncall.test/hook" } },
    HaloPSA: { config: { halowebhookurl: "https://halo.test/hook", haloUsername: "user", haloPassword: "pass" } },
    "HaloPSA/minimal": { config: { halowebhookurl: "https://halo.test/hook" } },
    "HaloPSA/user": { config: { halowebhookurl: "https://halo.test/hook", haloUsername: "user" } },
    "HaloPSA/password": { config: { halowebhookurl: "https://halo.test/hook", haloPassword: "pass" } },
    HeiiOnCall: { config: { heiiOnCallApiKey: "key", heiiOnCallTriggerId: "trigger" } },
    HomeAssistant: {
        config: {
            homeAssistantUrl: "https://home.test/",
            longLivedAccessToken: "token",
            notificationService: "mobile_app",
        },
    },
    "HomeAssistant/minimal": {
        config: { homeAssistantUrl: "https://home.test", longLivedAccessToken: "token" },
    },
    "HomeAssistant/persistent": {
        config: {
            homeAssistantUrl: "https://home.test",
            longLivedAccessToken: "token",
            notificationService: "persistent_notification",
        },
    },
    JiraServiceManagement: {
        config: { jsmEmail: "user@mail.test", jsmApiToken: "token", jsmCloudId: "cloud", jsmPriority: 2 },
        answer: json({ id: "alert" }),
    },
    "JiraServiceManagement/minimal": {
        config: { jsmEmail: "user@mail.test", jsmApiToken: "token", jsmCloudId: "cloud" },
        answer: json({ id: "alert" }),
    },
    Keep: { config: { webhookURL: "https://keep.test/", webhookAPIKey: "key" } },
    "Keep/no-slash": { config: { webhookURL: "https://keep.test", webhookAPIKey: "key" } },
    "Keep/path": { config: { webhookURL: "https://keep.test/base/", webhookAPIKey: "key" } },
    Kook: {
        config: { kookBotToken: "token", kookGuildID: "guild" },
        answer: json({ code: 0, message: "ok", data: {} }),
    },
    OneBot: {
        config: { httpAddr: "onebot.test", accessToken: "token", msgType: "group", recieverId: "42" },
    },
    "OneBot/private": {
        config: { httpAddr: "https://onebot.test/", accessToken: "token", msgType: "private", recieverId: "42" },
    },
    "OneBot/path": { config: { httpAddr: "https://onebot.test/base/", accessToken: "token", recieverId: "42" } },
    OneChat: { config: { accessToken: "token", botId: "bot", recieverId: "receiver" } },
    Onesender: {
        config: {
            onesenderURL: "https://onesender.test/send",
            onesenderToken: "token",
            onesenderReceiver: "100",
            onesenderTypeReceiver: "private",
        },
    },
    "Onesender/group": {
        config: {
            onesenderURL: "https://onesender.test/send",
            onesenderToken: "token",
            onesenderReceiver: "100",
            onesenderTypeReceiver: "group",
        },
    },
    Opsgenie: { config: { opsgenieApiKey: "key", opsgeniePriority: 2, opsgenieRegion: "eu" } },
    "Opsgenie/minimal": { config: { opsgenieApiKey: "key", opsgenieRegion: "us" } },
    PagerDuty: {
        config: {
            pagerdutyIntegrationKey: "key",
            pagerdutyIntegrationUrl: "https://pagerduty.test/enqueue",
            pagerdutyPriority: "critical",
            pagerdutyAutoResolve: "resolve",
        },
    },
    "PagerDuty/minimal": {
        config: { pagerdutyIntegrationKey: "key", pagerdutyIntegrationUrl: "https://pagerduty.test/enqueue" },
    },
    "PagerDuty/unresolved": {
        config: {
            pagerdutyIntegrationKey: "key",
            pagerdutyIntegrationUrl: "https://pagerduty.test/enqueue",
            pagerdutyAutoResolve: "0",
        },
    },
    PagerTree: {
        config: {
            pagertreeIntegrationUrl: "https://pagertree.test/hook",
            pagertreeUrgency: "high",
            pagertreeAutoResolve: "resolve",
        },
    },
    "PagerTree/minimal": { config: { pagertreeIntegrationUrl: "https://pagertree.test/hook" } },
    PushByTechulus: {
        config: {
            pushAPIKey: "key",
            pushTitle: "Title",
            pushChannel: "channel",
            pushSound: "bell",
            pushTimeSensitive: true,
        },
    },
    "PushByTechulus/minimal": { config: { pushAPIKey: "key" } },
    "PushByTechulus/cleared": { config: { pushAPIKey: "key", pushTitle: "", pushChannel: "", pushSound: "" } },
    "PushByTechulus/not-urgent": { config: { pushAPIKey: "key", pushTimeSensitive: false } },
    PushDeer: {
        config: { pushdeerKey: "key", pushdeerServer: "https://pushdeer.test/" },
        answer: json({ content: { result: ['{"success":"ok"}'] } }),
    },
    "PushDeer/minimal": {
        config: { pushdeerKey: "key" },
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
    "Resend/minimal": {
        config: { resendApiKey: "key", resendFromEmail: "from@mail.test", resendToEmail: "to@mail.test" },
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
    "SendGrid/minimal": {
        config: { sendgridApiKey: "key", sendgridFromEmail: "from@mail.test", sendgridToEmail: "to@mail.test" },
    },
    ServerChan: { config: { serverChanSendKey: "key" }, answer: json({ code: 0 }) },
    "ServerChan/v3": { config: { serverChanSendKey: "sctp123tkey" }, answer: json({ code: 0 }) },
    SevenIO: { config: { sevenioApiKey: "key", sevenioReceiver: "100", sevenioSender: "sender" } },
    "SevenIO/minimal": { config: { sevenioApiKey: "key", sevenioReceiver: 100 } },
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
    "SMSEagle/v1-contact": {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleApiType: "smseagle-apiv1",
            smseagleRecipientType: "smseagle-contact",
            smseagleRecipient: "contact",
            smseagleMsgType: "smseagle-sms",
            smseagleEncoding: true,
            smseaglePriority: 1,
        },
        answer: () => new Response("OK"),
    },
    "SMSEagle/v1-group": {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleApiType: "smseagle-apiv1",
            smseagleRecipientType: "smseagle-group",
            smseagleRecipient: "group",
            smseagleMsgType: "smseagle-sms",
        },
        answer: () => new Response("OK"),
    },
    "SMSEagle/v1-ring": {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleApiType: "smseagle-apiv1",
            smseagleRecipientType: "smseagle-to",
            smseagleRecipient: "100",
            smseagleMsgType: "smseagle-ring",
            smseagleDuration: 20,
        },
        answer: () => new Response("OK"),
    },
    "SMSEagle/v1-voice": {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleApiType: "smseagle-apiv1",
            smseagleRecipientType: "smseagle-to",
            smseagleRecipient: "100",
            smseagleMsgType: "smseagle-tts-advanced",
            smseagleDuration: 20,
            smseagleTtsModel: 3,
        },
        answer: () => new Response("OK"),
    },
    "SMSEagle/v2-ring": {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleApiType: "smseagle-apiv2",
            smseagleMsgType: "smseagle-ring",
            smseagleRecipientTo: "100",
        },
        answer: json([{ status: "queued" }]),
    },
    "SMSEagle/v2-tts": {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleApiType: "smseagle-apiv2",
            smseagleMsgType: "smseagle-tts",
            smseagleRecipientTo: "100",
            smseagleDuration: 20,
        },
        answer: json([{ status: "queued" }, { status: "failed" }]),
    },
    "SMSEagle/v2-voice": {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleApiType: "smseagle-apiv2",
            smseagleMsgType: "smseagle-tts-advanced",
            smseagleRecipientTo: "100",
            smseagleTtsModel: 3,
        },
        answer: json([{ status: "queued" }]),
    },
    "SMSEagle/v1-plain": {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleApiType: "smseagle-apiv1",
            smseagleRecipient: "100",
            smseagleEncoding: true,
            smseaglePriority: 1,
        },
        answer: () => new Response("OK"),
    },
    "SMSEagle/v1-plain-minimal": {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleApiType: "smseagle-apiv1",
            smseagleRecipientType: "smseagle-sms",
            smseagleRecipient: "100",
        },
        answer: () => new Response("OK"),
    },
    "SMSEagle/v1-tts": {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleApiType: "smseagle-apiv1",
            smseagleRecipientType: "smseagle-to",
            smseagleRecipient: "100",
            smseagleMsgType: "smseagle-tts",
        },
        answer: () => new Response("OK"),
    },
    // From a version that knew only one API.
    "SMSEagle/old": {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleRecipientType: "smseagle-to",
            smseagleRecipient: "100",
        },
        answer: () => new Response("OK"),
    },
    "SMSEagle/old-group": {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleRecipientType: "smseagle-group",
            smseagleRecipient: "group",
            smseagleEncoding: true,
            smseaglePriority: 1,
        },
        answer: () => new Response("OK"),
    },
    "SMSEagle/old-contact": {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleRecipientType: "smseagle-contact",
            smseagleRecipient: "contact",
        },
        answer: () => new Response("OK"),
    },
    "SMSEagle/v1-old": {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleApiType: "smseagle-apiv1",
            smseagleRecipientType: "smseagle-to",
            smseagleRecipient: "100",
        },
        answer: () => new Response("OK"),
    },
    "SMSEagle/v2-old": {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleApiType: "smseagle-apiv2",
            smseagleRecipientTo: "100",
        },
        answer: json([{ status: "queued" }]),
    },
    "SMSEagle/v2-contact": {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleApiType: "smseagle-apiv2",
            smseagleMsgType: "smseagle-sms",
            smseagleRecipientContact: "1,2",
        },
        answer: json([{ status: "queued" }, { status: "failed" }]),
    },
    "SMSEagle/v2-voice-minimal": {
        config: {
            smseagleUrl: "https://smseagle.test",
            smseagleToken: "token",
            smseagleApiType: "smseagle-apiv2",
            smseagleMsgType: "smseagle-tts-advanced",
            smseagleRecipientTo: "100",
        },
        answer: json([{ status: "queued" }, { status: "failed" }]),
    },
    SMSManager: { config: { smsmanagerApiKey: "key", numbers: "+100;200", messageType: "economy" } },
    SMSPartner: {
        config: { smspartnerApikey: "key", smspartnerPhoneNumber: "100", smspartnerSenderName: "sender" },
    },
    SMSPlanet: {
        config: { smsplanetApiToken: "token", smsplanetPhoneNumbers: "+48100, 200", smsplanetSenderName: "sender" },
        answer: json({ messageId: 1 }),
    },
    "SMSPlanet/lines": {
        config: { smsplanetApiToken: "token", smsplanetPhoneNumbers: "+48100\n200 ;, 300;\n\n" },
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
    "Splunk/minimal": { config: { splunkRestURL: "https://splunk.test/key" } },
    "Splunk/unresolved": {
        config: { splunkRestURL: "https://splunk.test/key", splunkSeverity: "WARNING", splunkAutoResolve: "0" },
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
    "Teltonika/minimal": {
        config: {
            teltonikaUrl: "https://teltonika.test",
            teltonikaUsername: "user",
            teltonikaPassword: "pass",
            teltonikaModem: "1-1",
            teltonikaPhoneNumber: "+100",
        },
        answer: json({ success: true, data: { token: "issued" } }),
    },
    VK: {
        config: { vkAccessToken: "token", vkPeerId: "42", vkApiVersion: "5.199", vkDontParseLinks: true },
        answer: json({ response: 1 }),
    },
    "VK/minimal": {
        config: { vkAccessToken: "token", vkPeerId: "42", vkApiVersion: "5.199" },
        answer: json({ response: 1 }),
    },
    VKTeams: {
        config: {
            vkteamsBaseUrl: "https://vkteams.test",
            vkteamsBotToken: "token",
            vkteamsChatId: "chat",
        },
    },
    "VKTeams/plain-template": {
        config: {
            vkteamsBotToken: "token",
            vkteamsChatId: "chat",
            vkteamsUseTemplate: true,
            vkteamsTemplate: template,
            vkteamsTemplateFormat: "plain",
        },
    },
    "VKTeams/template": {
        config: {
            vkteamsBotToken: "token",
            vkteamsChatId: "chat",
            vkteamsUseTemplate: true,
            vkteamsTemplate: template,
            vkteamsTemplateFormat: "HTML",
        },
    },
    "VKTeams/old-template": {
        config: {
            vkteamsBotToken: "token",
            vkteamsChatId: "chat",
            vkteamsUseTemplate: true,
            vkteamsTemplate: template,
        },
    },
    "VKTeams/empty-template": {
        config: { vkteamsBotToken: "token", vkteamsChatId: "chat", vkteamsUseTemplate: true, vkteamsTemplate: "" },
    },
    "VKTeams/unused-template": {
        config: {
            vkteamsBotToken: "token",
            vkteamsChatId: "chat",
            vkteamsUseTemplate: false,
            vkteamsTemplate: template,
            vkteamsTemplateFormat: "HTML",
        },
    },
    WPush: { config: { wpushAPIkey: "key", wpushChannel: "wechat" }, answer: json({ code: 0 }) },
    WeCom: { config: { weComBotKey: "key", weComMentionedMobileList: "100,200" } },
    "WeCom/minimal": { config: { weComBotKey: "key" } },
    "WeCom/no-numbers": { config: { weComBotKey: "key", weComMentionedMobileList: " , " } },
    Whatsapp360messenger: {
        config: {
            Whatsapp360messengerAuthToken: "token",
            Whatsapp360messengerRecipient: "100",
            Whatsapp360messengerGroupIds: ["group"],
        },
    },
    "Whatsapp360messenger/template": {
        config: {
            Whatsapp360messengerAuthToken: "token",
            Whatsapp360messengerRecipient: "100, 200; 300",
            Whatsapp360messengerUseTemplate: true,
            Whatsapp360messengerTemplate:
                "{% if monitorJSON %}{{ monitorJSON['name'] }} at {{ monitorJSON['url'] }}: {% endif %}{{ msg }}",
        },
        isParallel: true,
    },
    "Whatsapp360messenger/unconditional-template": {
        config: {
            Whatsapp360messengerAuthToken: "token",
            Whatsapp360messengerRecipient: "100",
            Whatsapp360messengerUseTemplate: true,
            Whatsapp360messengerTemplate: "{{ monitorJSON['name'] }} at {{ monitorJSON['url'] }}: {{ msg }}!",
        },
    },
    "Whatsapp360messenger/group": {
        config: {
            Whatsapp360messengerAuthToken: "token",
            Whatsapp360messengerGroupId: "group-1, group-2",
        },
        isParallel: true,
    },
    "Whatsapp360messenger/groups": {
        config: {
            Whatsapp360messengerAuthToken: "token",
            Whatsapp360messengerRecipient: "",
            Whatsapp360messengerGroupIds: [" group-1 ", "", { id: 2 }, { id: "" }, { name: "group" }, null, 3],
            Whatsapp360messengerGroupId: "old",
            Whatsapp360messengerUseTemplate: true,
            Whatsapp360messengerTemplate: "",
        },
        isParallel: true,
    },
    "Whatsapp360messenger/unused-template": {
        config: {
            Whatsapp360messengerAuthToken: "token",
            Whatsapp360messengerRecipient: "100",
            Whatsapp360messengerGroupIds: "",
            Whatsapp360messengerGroupId: " ",
            Whatsapp360messengerUseTemplate: false,
            Whatsapp360messengerTemplate: template,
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
    "discord/minimal": { config: { discordWebhookUrl: "https://discord.test/hook" } },
    // What Discord answers for a webhook without a picture.
    "discord/no-avatar": {
        config: { discordWebhookUrl: "https://discord.test/hook" },
        answer: json({ avatar: null }),
    },
    "discord/forum": {
        config: {
            discordWebhookUrl: "https://discord.test/hook",
            discordChannelType: "createNewForumPost",
            postName: "Post",
            disableUrl: true,
        },
        answer: json({ avatar: "avatar" }),
    },
    "discord/minimalist": {
        config: {
            discordWebhookUrl: "https://discord.test/hook",
            discordMessageFormat: "minimalist",
            discordChannelType: "createNewForumPost",
            postName: "Post",
            discordSuppressNotifications: true,
        },
    },
    // The form keeps the settings of a choice that the owner has changed.
    "discord/minimalist-leftovers": {
        config: {
            discordWebhookUrl: "https://discord.test/hook",
            discordMessageFormat: "minimalist",
            discordChannelType: "channel",
            postName: "Post",
            threadId: "42",
        },
        answer: json({ avatar: "avatar" }),
    },
    "discord/template-leftovers": {
        config: {
            discordWebhookUrl: "https://discord.test/hook",
            discordMessageFormat: "custom",
            discordMessageTemplate: template,
            discordChannelType: "channel",
            postName: "Post",
            threadId: "42",
        },
        answer: json({ avatar: "avatar" }),
    },
    "discord/old-unused-template": {
        config: {
            discordWebhookUrl: "https://discord.test/hook",
            discordUseMessageTemplate: false,
            discordMessageTemplate: template,
            discordChannelType: "channel",
            postName: "Post",
            threadId: "42",
        },
    },
    "discord/empty-template": {
        config: {
            discordWebhookUrl: "https://discord.test/hook",
            discordMessageFormat: "custom",
            discordMessageTemplate: " ",
        },
    },
    "discord/silent-template": {
        config: {
            discordWebhookUrl: "https://discord.test/hook",
            discordMessageFormat: "custom",
            discordMessageTemplate: template,
            discordSuppressNotifications: true,
        },
    },
    "discord/unused-template": {
        config: {
            discordWebhookUrl: "https://discord.test/hook",
            discordMessageFormat: "normal",
            discordUseMessageTemplate: true,
            discordMessageTemplate: template,
        },
    },
    "discord/old-template": {
        config: {
            discordWebhookUrl: "https://discord.test/hook",
            discordUseMessageTemplate: true,
            discordMessageTemplate: template,
            discordChannelType: "createNewForumPost",
            postName: "Post",
        },
    },
    egosms: {
        config: {
            egosmsUsername: "user",
            egosmsPassword: "pass",
            egosmsSender: "sender",
            egosmsPhoneNumber: "100",
        },
        answer: () => new Response("OK"),
    },
    "egosms/minimal": {
        config: { egosmsUsername: "user", egosmsPassword: "pass", egosmsPhoneNumber: "100" },
        answer: () => new Response("OK"),
    },
    evolution: {
        config: {
            evolutionApiUrl: "https://evolution.test/",
            evolutionAuthToken: "token",
            evolutionInstanceName: "instance",
            evolutionRecipient: "100",
        },
    },
    "evolution/no-template": {
        config: {
            evolutionAuthToken: "token",
            evolutionInstanceName: "instance",
            evolutionRecipient: "100",
            evolutionUseCustomMessage: true,
        },
    },
    "evolution/template": {
        config: {
            evolutionAuthToken: "token",
            evolutionInstanceName: "instance",
            evolutionRecipient: "100",
            evolutionUseCustomMessage: true,
            evolutionCustomMessage: template,
        },
    },
    "evolution/empty-template": {
        config: {
            evolutionAuthToken: "token",
            evolutionInstanceName: "instance",
            evolutionRecipient: "100",
            evolutionUseCustomMessage: true,
            evolutionCustomMessage: " ",
        },
    },
    "evolution/unused-template": {
        config: {
            evolutionAuthToken: "token",
            evolutionInstanceName: "instance",
            evolutionRecipient: "100",
            evolutionUseCustomMessage: false,
            evolutionCustomMessage: template,
        },
    },
    fluxer: { config: { fluxerWebhookUrl: "https://fluxer.test/hook", fluxerUsername: "Monitor" } },
    "fluxer/prefix": {
        config: {
            fluxerWebhookUrl: "https://fluxer.test/hook",
            fluxerMessageFormat: "normal",
            fluxerPrefixMessage: "@here",
            disableUrl: true,
        },
        answer: json({ avatar: "avatar" }),
    },
    "fluxer/minimalist": {
        config: { fluxerWebhookUrl: "https://fluxer.test/hook", fluxerMessageFormat: "minimalist" },
    },
    "fluxer/minimalist-avatar": {
        config: { fluxerWebhookUrl: "https://fluxer.test/hook", fluxerMessageFormat: "minimalist" },
        answer: json({ avatar: "avatar" }),
    },
    "fluxer/template-avatar": {
        config: {
            fluxerWebhookUrl: "https://fluxer.test/hook",
            fluxerMessageFormat: "custom",
            fluxerMessageTemplate: template,
        },
        answer: json({ avatar: "avatar" }),
    },
    "fluxer/old-unused-template": {
        config: {
            fluxerWebhookUrl: "https://fluxer.test/hook",
            fluxerUseMessageTemplate: false,
            fluxerMessageTemplate: template,
        },
    },
    "fluxer/empty-template": {
        config: {
            fluxerWebhookUrl: "https://fluxer.test/hook",
            fluxerMessageFormat: "custom",
            fluxerMessageTemplate: " ",
        },
    },
    "fluxer/unused-template": {
        config: {
            fluxerWebhookUrl: "https://fluxer.test/hook",
            fluxerMessageFormat: "normal",
            fluxerUseMessageTemplate: true,
            fluxerMessageTemplate: template,
        },
    },
    "fluxer/template": {
        config: {
            fluxerWebhookUrl: "https://fluxer.test/hook",
            fluxerUseMessageTemplate: true,
            fluxerMessageTemplate: template,
        },
    },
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
    "gorush/minimal": {
        config: { gorushServerURL: "https://gorush.test", gorushDeviceToken: "token", gorushRetry: "" },
    },
    gotify: {
        config: { gotifyserverurl: "https://gotify.test/", gotifyapplicationToken: "token", gotifyPriority: 5 },
    },
    "gotify/minimal": {
        config: { gotifyserverurl: "https://gotify.test", gotifyapplicationToken: "token" },
    },
    "gotify/path": { config: { gotifyserverurl: "https://gotify.test/base/", gotifyapplicationToken: "token" } },
    gtxmessaging: { config: { gtxMessagingApiKey: "key", gtxMessagingFrom: "sender", gtxMessagingTo: "100" } },
    line: { config: { lineChannelAccessToken: "token", lineUserID: "user" } },
    lunasea: { config: { lunaseaTarget: "user", lunaseaUserID: "user", lunaseaDevice: "device" } },
    "lunasea/minimal": { config: { lunaseaTarget: "device", lunaseaDevice: "device" } },
    matrix: {
        config: { homeserverUrl: "https://matrix.test", internalRoomId: "!room:matrix.test", accessToken: "token" },
    },
    "matrix/template": {
        config: {
            homeserverUrl: "https://matrix.test",
            internalRoomId: "!room:matrix.test",
            accessToken: "token",
            matrixUseTemplate: true,
            matrixTemplate: template,
        },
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
    "mattermost/minimal": { config: { mattermostWebhookUrl: "https://mattermost.test/hook" } },
    "mattermost/one-icon": {
        config: { mattermostWebhookUrl: "https://mattermost.test/hook", mattermosticonemo: ":bell:" },
    },
    max: { config: { maxApiUrl: "https://max.test", maxBotToken: "token", maxChatID: "chat" } },
    "max/plain-template": {
        config: {
            maxBotToken: "token",
            maxChatID: "chat",
            maxUseTemplate: true,
            maxTemplate: template,
            maxTemplateFormat: "plain",
        },
    },
    "max/template": {
        config: {
            maxBotToken: "token",
            maxChatID: "chat",
            maxUseTemplate: true,
            maxTemplate: template,
            maxTemplateFormat: "markdown",
        },
    },
    "max/old-template": {
        config: { maxBotToken: "token", maxChatID: "chat", maxUseTemplate: true, maxTemplate: template },
    },
    "max/empty-template": {
        config: { maxBotToken: "token", maxChatID: "chat", maxUseTemplate: true, maxTemplate: "" },
    },
    "max/unused-template": {
        config: { maxBotToken: "token", maxChatID: "chat", maxUseTemplate: false, maxTemplate: template },
    },
    nextcloudtalk: {
        config: {
            host: "https://nextcloud.test",
            conversationToken: "conversation",
            botSecret: "secret",
            sendSilentUp: true,
        },
        answer: json({}, 201),
    },
    "nextcloudtalk/silent-down": {
        config: {
            host: "https://nextcloud.test",
            conversationToken: "conversation",
            botSecret: "secret",
            sendSilentDown: true,
        },
        answer: json({}, 201),
    },
    notifery: { config: { notiferyApiKey: "key", notiferyGroup: "group", notiferyTitle: "Title" } },
    "notifery/minimal": { config: { notiferyApiKey: "key" } },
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
    "ntfy/minimal": { config: { ntfyserverurl: "https://ntfy.test", ntfytopic: "topic" } },
    "ntfy/template": {
        config: {
            ntfyserverurl: "https://ntfy.test",
            ntfytopic: "topic",
            ntfyPriority: 5,
            ntfyAuthenticationMethod: "accessToken",
            ntfyaccesstoken: "token",
            ntfyUseTemplate: true,
            ntfyCustomTitle: " {{ name }} is {{ status }} ",
            ntfyCustomMessage: template,
        },
    },
    "ntfy/empty-template": {
        config: {
            ntfyserverurl: "https://ntfy.test",
            ntfytopic: "topic",
            ntfyPriority: 3,
            ntfyUseTemplate: true,
            ntfyCustomTitle: " ",
            ntfyCustomMessage: "",
        },
    },
    "ntfy/unused-template": {
        config: {
            ntfyserverurl: "https://ntfy.test",
            ntfytopic: "topic",
            ntfyPriority: 2,
            ntfyPriorityDown: 1,
            ntfyUseTemplate: false,
            ntfyCustomTitle: template,
            ntfyCustomMessage: template,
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
    "octopush/v1-low-cost": {
        config: {
            octopushVersion: "1",
            octopushDMLogin: "login",
            octopushDMAPIKey: "key",
            octopushDMPhoneNumber: "100",
            octopushDMSenderName: "sender",
            octopushDMSMSType: "sms_low_cost",
        },
        answer: () => Response.json({ error_code: "000" }),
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
    "promosms/long": {
        config: {
            promosmsLogin: "login",
            promosmsPassword: "password",
            promosmsPhoneNumber: "100",
            promosmsAllowLongSMS: true,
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
    "pushover/minimal": { config: { pushoveruserkey: "user", pushoverapptoken: "token" } },
    "pushover/down-sound": {
        config: { pushoveruserkey: "user", pushoverapptoken: "token", pushoversounds: "siren", pushoversounds_up: "" },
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
    "rocket.chat/minimal": { config: { rocketwebhookURL: "https://rocket.test/hook" } },
    serwersms: {
        config: {
            serwersmsUsername: "user",
            serwersmsPassword: "pass",
            serwersmsRecipientType: "phone",
            serwersmsPhoneNumber: "100",
            serwersmsSenderName: "sender",
        },
    },
    "serwersms/group": {
        config: {
            serwersmsUsername: "user",
            serwersmsPassword: "pass",
            serwersmsRecipientType: "group",
            serwersmsGroupId: "group",
        },
    },
    signal: {
        config: { signalURL: "https://signal.test/v2/send", signalNumber: "+100", signalRecipients: "+200, +300" },
    },
    "signal/template": {
        config: {
            signalURL: "https://signal.test/v2/send",
            signalNumber: "+100",
            signalRecipients: "+200",
            signalUseTemplate: true,
            signalTemplate: template,
        },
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
    "slack/without-group": {
        config: { slackwebhookURL: "https://slack.test/hook", slackIncludeGroupName: false },
    },
    "slack/rich-without-group": {
        config: { slackwebhookURL: "https://slack.test/hook", slackrichmessage: true, slackIncludeGroupName: false },
    },
    "slack/minimal": { config: { slackwebhookURL: "https://slack.test/hook" } },
    "slack/template": {
        config: {
            slackwebhookURL: "https://slack.test/hook",
            slackrichmessage: true,
            slackUseTemplate: true,
            slackTemplate: template,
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
    "smsc/minimal": {
        config: { smscLogin: "login", smscPassword: "password", smscToNumber: "100", smscSenderName: "" },
        answer: json({ id: 1 }),
    },
    smsir: { config: { smsirApiKey: "key", smsirNumber: "09123456789", smsirTemplate: "42" } },
    "smsir/many": {
        config: {
            smsirApiKey: "key",
            smsirNumber: "09123456789,9120000000,0912345678,19123456789,09123abcdef",
            smsirTemplate: "42",
        },
        isParallel: true,
    },
    squadcast: { config: { squadcastWebhookURL: "https://squadcast.test/hook" } },
    stackfield: { config: { stackfieldwebhookURL: "https://stackfield.test/hook" } },
    teams: { config: { webhookUrl: "https://teams.test/hook", teamsEnableTags: true } },
    "teams/minimal": { config: { webhookUrl: "https://teams.test/hook" } },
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
    "telegram/minimal": { config: { telegramBotToken: "token", telegramChatID: "chat" } },
    "telegram/template": {
        config: {
            telegramBotToken: "token",
            telegramChatID: "chat",
            telegramUseTemplate: true,
            telegramTemplateParseMode: "MarkdownV2",
            telegramTemplate: template,
        },
    },
    "telegram/escaped-values": {
        config: {
            telegramBotToken: "token",
            telegramChatID: "chat",
            telegramUseTemplate: true,
            telegramTemplateParseMode: "MarkdownV2",
            telegramTemplate:
                "{{ heartbeatJSON.timezoneOffset }} [{{ monitorJSON.hostname }}] {{ monitorJSON.tags | map: 'color' | join: ' ' }} {{ msg }}",
        },
    },
    "telegram/html-template": {
        config: {
            telegramBotToken: "token",
            telegramChatID: "chat",
            telegramUseTemplate: true,
            telegramTemplateParseMode: "HTML",
            telegramTemplate: template,
        },
    },
    "telegram/plain-template": {
        config: {
            telegramBotToken: "token",
            telegramChatID: "chat",
            telegramUseTemplate: true,
            telegramTemplateParseMode: "plain",
            telegramTemplate: template,
        },
    },
    "telegram/template-off": {
        config: {
            telegramBotToken: "token",
            telegramChatID: "chat",
            telegramUseTemplate: false,
            telegramTemplateParseMode: "HTML",
            telegramTemplate: template,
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
    "telnyx/minimal": {
        config: { telnyxApiKey: "key", telnyxPhoneNumber: "+100", telnyxToNumber: "+200" },
    },
    threema: {
        config: {
            threemaSenderIdentity: "*SENDER1",
            threemaSecret: "secret",
            threemaRecipient: "RECIPIEN",
            threemaRecipientType: "identity",
        },
    },
    "threema/phone": {
        config: {
            threemaSenderIdentity: "*SENDER1",
            threemaSecret: "secret",
            threemaRecipient: "+100",
            threemaRecipientType: "phone",
        },
    },
    "threema/email": {
        config: {
            threemaSenderIdentity: "*SENDER1",
            threemaSecret: "secret",
            threemaRecipient: "to@mail.test",
            threemaRecipientType: "email",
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
    "twilio/minimal": {
        config: {
            twilioAccountSID: "sid",
            twilioAuthToken: "token",
            twilioFromNumber: "+100",
            twilioToNumber: "+200",
        },
    },
    waha: {
        config: { wahaApiUrl: "https://waha.test/", wahaApiKey: "key", wahaSession: "default", wahaChatId: "100" },
    },
    webhook: { config: { webhookURL: "https://webhook.test/hook", webhookContentType: "json" } },
    "webhook/form-data": {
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
    "webhook/get": {
        config: { webhookURL: "https://webhook.test/hook?key=1", httpMethod: "GET", webhookContentType: "json" },
    },
    "webhook/minimal": { config: { webhookURL: "https://webhook.test/hook" } },
    "webhook/content-type": {
        config: {
            webhookURL: "https://webhook.test/hook",
            httpMethod: "post",
            webhookContentType: "json",
            webhookAdditionalHeaders: '{"Content-Type": "application/x-contract", "Authorization": "Bearer token"}',
        },
    },
    "webhook/empty-content-type": {
        config: {
            webhookURL: "https://webhook.test/hook",
            webhookContentType: "json",
            webhookAdditionalHeaders: '{"Content-Type": " ", "X-Contract": "yes"}',
        },
    },
    "webhook/template-content-type": {
        config: {
            webhookURL: "https://webhook.test/hook",
            webhookContentType: "custom",
            webhookCustomBody: "{{ msg }}",
            webhookAdditionalHeaders: '{"content-type": "text/x-contract"}',
        },
    },
    whapi: { config: { whapiApiUrl: "https://whapi.test/", whapiAuthToken: "token", whapiRecipient: "100" } },
    "whapi/minimal": { config: { whapiAuthToken: "token", whapiRecipient: "100" } },
} satisfies Record<string, Provider>;

const providers = new Map<string, Provider>(Object.entries(recorded));

/** Each configuration above, and as `name/form` what the form stores. */
export const httpProviders = new Map([
    ...providers,
    ...[...formSettings].map(([name, config]): [string, Provider] => [
        `${name}/form`,
        { ...providers.get(name), ...formAnswers.get(name), config },
    ]),
]);

/** Providers that do not use the shared HTTP client. Each has its own test. */
export const otherProviders = ["Webpush", "apprise", "nostr", "smtp"];

/** Failures that a provider reads in an answer. Without a status of its own, the answer has status 200. */
export const failureAnswers: Array<[name: string, body: Json | ((request: OutboundRequest) => Response)]> = [
    ["AliyunSMS", { Code: "isv.OUT_OF_SERVICE", Message: "no credit" }],
    ["Cellsynt", "Error: no credit"],
    ["DingDing", { errcode: 310_000, errmsg: "no permission" }],
    ["PushDeer", { code: 80_501, error: "no such key" }],
    ["PushDeer", { content: { result: [] } }],
    ["PushDeer", { content: { result: ['{"success":"failed","reason":"no device"}'] } }],
    ["SMSEagle", [{ status: "failed", message: "no modem" }]],
    ["SMSEagle/v1", "wrong login"],
    ["SMSPartner", { success: false, message: "no credit" }],
    ["SMSPlanet", { errorMsg: "no credit", errorCode: 101 }],
    ["Teltonika", { success: false, errors: [{ error: "no login" }] }],
    [
        "Teltonika",
        ({ url }) =>
            Response.json(
                url.endsWith("/login") ? { success: true, data: { token: "token" } } : { success: false, errors: [] }
            ),
    ],
    ["VK", { error: { error_code: 5, error_msg: "no permission" } }],
    ["VKTeams", { ok: false, description: "no such chat" }],
    ["WPush", { code: 1, message: "no such key" }],
    ["YZJ", { success: false, error: "no permission", errorCode: 1 }],
    ["clicksendsms", { data: { messages: [{ status: "INSUFFICIENT_CREDIT" }] } }],
    ["egosms", "Money Not Enough"],
    ["octopush/v1", { error_code: "102" }],
    ["promosms", { response: { status: 103 } }],
    ["serwersms", { error: { code: 1001, type: "Login", message: "no such user" } }],
    ["serwersms", { success: false }],
    ["SMSManager", () => new Response("OK|1|100\nERROR|102")],
    ["smsc", { error: "no credit", error_code: 3 }],
    ["smsc", { error: "cannot be delivered", error_code: 8, id: 2 }],
    ["smsir", { status: 10, message: "no such key" }],
    ["threema", () => new Response("", { status: 402 })],
    ["telegram", { ok: false, description: "no such chat" }],
    ["SMSEagle", () => Response.json([{ status: "queued" }], { status: 201 })],
    // Without a retry it does not wait.
    ["GoogleChat", () => new Response("", { status: 429 })],
    // Version 1 of the server answers with a text.
    ["Bark/v1", '{"code":400,"data":null,"message":"no such device","timestamp":1}'],
    ["PushByTechulus", { success: false, message: "no device" }],
    ["PushByTechulus", { success: true, responses: [{ success: false, message: "no token" }] }],
    ["PushByTechulus", { success: true, responses: [{ success: false }, { success: true }] }],
    ["PushPlus", { code: 903, msg: "no such user", data: null }],
    ["ServerChan", { code: 40_001, message: "no such sender" }],
    // JSON with another content type.
    ["ServerChan", '{"code":0}'],
    ["SpugPush", { code: 404, msg: "no such template" }],
    ["gorush", { success: "ok", counts: 0, logs: [] }],
    ["gorush", { success: "ok", counts: 1, logs: [{ type: "failed-push", error: "Unregistered" }] }],
    // Delivered: an empty list has no failure.
    ["gorush", { success: "ok", counts: 1, logs: [] }],
    ["PushByTechulus", { success: true, responses: [] }],
    ["Splunk/minimal", { result: "failure", message: "Missing fields: message_type" }],
    ["Kook", { code: 40_100, message: "no such bot", data: [] }],
    ["bale", { ok: false, error_code: 403, description: "no such chat" }],
    ["OneBot", { status: "failed", retcode: 100, data: null }],
    // Accepted: the result is not known yet.
    ["OneBot", { status: "async", retcode: 1, data: null }],
    ["whapi", { sent: false }],
    ["Bitrix24", { result: false }],
    ["SevenIO", { success: "500", total_price: 0, messages: [] }],
    ["SevenIO", "900"],
    [
        "Teltonika",
        ({ url }) =>
            Response.json(
                url.endsWith("/login")
                    ? { success: true, data: { token: "tk-issued-9f3a7c21d5" } }
                    : { success: false, errors: [{ error: "tk-issued-9f3a7c21d5 expired" }] }
            ),
    ],
    // JSON with the content type of a text.
    ["VKTeams", '{"ok":false,"description":"no such chat"}'],
    ["AliyunSMS", { Code: "isv.OUT_OF_SERVICE", Message: "OK" }],
    ["AliyunSMS", { Message: "OK" }],
    ["Feishu", { code: 19_021, msg: "sign match fail" }],
    ["WeCom", { errcode: 93_000, errmsg: "invalid webhook url" }],
];
