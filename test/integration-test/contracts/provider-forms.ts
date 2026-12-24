import type { Fields } from "./harness";

/** What the form stores with every provider. It starts with Telegram, whose form leaves its default behind. */
const common = {
    isDefault: false,
    resendInterval: 0,
    applyExisting: false,
    telegramServerUrl: "https://api.telegram.org",
};

const providers = {
    AlertNow: {
        alertNowWebhookURL: "https://alertnow.test/hook",
    },
    AliyunSMS: {
        accessKeyId: "key-id",
        secretAccessKey: "secret",
        phonenumber: "10000",
        templateCode: "SMS_1",
        signName: "sign",
    },
    Bark: {
        apiVersion: "v1",
        barkSound: "alarm",
        barkEndpoint: "https://bark.test/key",
        barkGroup: "group",
    },
    Bitrix24: {
        bitrix24WebhookURL: "https://bitrix.test/rest",
        bitrix24UserID: "7",
    },
    Brevo: {
        brevoSubject: "Notification from Your iglo.monitor",
        brevoFromName: "iglo.monitor",
        brevoApiKey: "key",
        brevoFromEmail: "from@mail.test",
        brevoToEmail: "to@mail.test",
        brevoCcEmail: "",
        brevoBccEmail: "",
    },
    CallMeBot: {
        callMeBotEndpoint: "https://callmebot.test/send?phone=1",
    },
    Cellsynt: {
        cellsyntOriginatortype: "alpha",
        cellsyntOriginator: "iglo",
        cellsyntLogin: "login",
        cellsyntPassword: "password",
        cellsyntDestination: "004600000",
    },
    DingDing: {
        mentioning: "nobody",
        mobileList: [],
        userList: [],
        webHookUrl: "https://dingding.test/send?access_token=token",
        secretKey: "secret",
    },
    Elks: {
        elksUsername: "user",
        elksAuthToken: "token",
        elksFromNumber: "sender",
        elksToNumber: "+100",
    },
    Feishu: {
        feishuWebHookUrl: "https://feishu.test/hook",
    },
    FlashDuty: {
        flashdutySeverity: "Info",
        flashdutyIntegrationKey: "key",
    },
    FreeMobile: {
        freemobileUser: "user",
        freemobilePass: "pass",
    },
    GoAlert: {
        goAlertBaseURL: "https://goalert.test",
        goAlertToken: "token",
    },
    GoogleChat: {
        googleChatMaxRetries: 1,
        googleChatWebhookURL: "https://googlechat.test/hook",
    },
    GoogleSheets: {
        googleSheetsWebhookUrl: "https://sheets.test/hook",
    },
    GrafanaOncall: {
        GrafanaOncallURL: "https://oncall.test/hook",
    },
    HaloPSA: {
        halowebhookurl: "https://halo.test/hook",
        haloUsername: "",
        haloPassword: "",
    },
    HeiiOnCall: {
        heiiOnCallApiKey: "key",
        heiiOnCallTriggerId: "trigger",
    },
    HomeAssistant: {
        homeAssistantUrl: "https://home.test/",
        longLivedAccessToken: "token",
        notificationService: "",
    },
    JiraServiceManagement: {
        jsmCloudId: "cloud",
        jsmEmail: "user@mail.test",
        jsmApiToken: "token",
        jsmPriority: "",
    },
    Keep: {
        webhookURL: "https://keep.test/",
        webhookAPIKey: "key",
    },
    Kook: {
        kookBotToken: "token",
        kookGuildID: "guild",
    },
    OneBot: {
        httpAddr: "onebot.test",
        accessToken: "token",
        recieverId: "42",
    },
    OneChat: {
        accessToken: "token",
        recieverId: "receiver",
        botId: "bot",
    },
    Onesender: {
        onesenderTypeReceiver: "private",
        onesenderURL: "https://onesender.test/send",
        onesenderToken: "token",
        onesenderReceiver: "100",
    },
    Opsgenie: {
        opsgenieRegion: "us",
        opsgenieApiKey: "key",
        opsgeniePriority: "",
    },
    PagerDuty: {
        pagerdutyIntegrationUrl: "https://events.pagerduty.com/v2/enqueue",
        pagerdutyIntegrationKey: "key",
    },
    PagerTree: {
        pagertreeIntegrationUrl: "https://pagertree.test/hook",
    },
    PushByTechulus: {
        pushTitle: "iglo.monitor",
        pushChannel: "iglo-monitor",
        pushSound: "default",
        pushTimeSensitive: true,
        pushAPIKey: "key",
    },
    PushDeer: {
        pushdeerServer: "",
        pushdeerKey: "key",
    },
    PushPlus: {
        pushPlusSendKey: "key",
    },
    Resend: {
        resendSubject: "Notification from Your iglo.monitor",
        resendFromName: "iglo.monitor",
        resendApiKey: "key",
        resendFromEmail: "from@mail.test",
        resendToEmail: "to@mail.test, to2@mail.test",
    },
    SendGrid: {
        sendgridSubject: "Notification from Your iglo.monitor",
        sendgridApiKey: "key",
        sendgridFromEmail: "from@mail.test",
        sendgridToEmail: "to@mail.test",
        sendgridCcEmail: "",
        sendgridBccEmail: "",
    },
    ServerChan: {
        serverChanSendKey: "key",
    },
    SevenIO: {
        sevenioSender: "iglo.monitor",
        sevenioApiKey: "key",
        sevenioReceiver: 100,
    },
    SIGNL4: {
        webhookURL: "https://signl4.test/hook",
    },
    SMSEagle: {
        smseagleApiType: "smseagle-apiv1",
        smseagleMsgType: "smseagle-sms",
        smseagleRecipientType: "smseagle-to",
        smseagleUrl: "https://smseagle.test",
        smseagleToken: "token",
        smseagleRecipient: "100",
        smseaglePriority: 1,
    },
    SMSManager: {
        smsmanagerApiKey: "key",
        numbers: "+100;200",
    },
    SMSPartner: {
        smspartnerApikey: "key",
        smspartnerPhoneNumber: "100",
        smspartnerSenderName: "sender",
    },
    SMSPlanet: {
        smsplanetApiToken: "token",
        smsplanetSenderName: "",
        smsplanetPhoneNumbers: "+48100, 200",
    },
    Splunk: {
        splunkRestURL: "https://splunk.test/key",
    },
    SpugPush: {
        templateKey: "key",
    },
    Teltonika: {
        teltonikaUrl: "https://teltonika.test/ignored",
        teltonikaUsername: "user",
        teltonikaPassword: "pass",
        teltonikaModem: "1-1",
        teltonikaPhoneNumber: "+1000000000",
    },
    VK: {
        vkApiVersion: "5.199",
        vkDontParseLinks: false,
        vkAccessToken: "token",
        vkPeerId: "42",
    },
    VKTeams: {
        vkteamsBaseUrl: "https://myteam.mail.ru",
        vkteamsTemplateFormat: "plain",
        vkteamsBotToken: "token",
        vkteamsChatId: "chat",
    },
    WPush: {
        wpushAPIkey: "key",
        wpushChannel: "wechat",
    },
    WeCom: {
        weComBotKey: "key",
        weComMentionedMobileList: "",
    },
    Whatsapp360messenger: {
        Whatsapp360messengerGroupIds: [],
        Whatsapp360messengerAuthToken: "token",
        Whatsapp360messengerRecipient: "100",
    },
    YZJ: {
        yzjWebHookUrl: "https://yzj.test/hook",
        yzjToken: "token",
    },
    ZohoCliq: {
        webhookUrl: "https://cliq.test/hook",
    },
    alerta: {
        alertaApiEndpoint: "https://alerta.test/alert",
        alertaEnvironment: "Production",
        alertaApiKey: "key",
        alertaAlertState: "critical",
        alertaRecoverState: "cleared",
    },
    bale: {
        baleBotToken: "token",
        baleChatID: "chat",
    },
    clicksendsms: {
        clicksendsmsLogin: "login",
        clicksendsmsPassword: "password",
        clicksendsmsToNumber: "100",
        clicksendsmsSenderName: "",
    },
    discord: {
        discordChannelType: "channel",
        disableUrl: false,
        discordSuppressNotifications: false,
        discordMessageFormat: "normal",
        discordWebhookUrl: "https://discord.test/hook",
        discordUsername: "",
        discordPrefixMessage: "",
    },
    egosms: {
        egosmsSender: "EGOSMS",
        egosmsUsername: "user",
        egosmsPassword: "pass",
        egosmsPhoneNumber: "100",
    },
    evolution: {
        evolutionInstanceName: "instance",
        evolutionApiUrl: "",
        evolutionAuthToken: "token",
        evolutionRecipient: "100",
    },
    fluxer: {
        fluxerChannelType: "channel",
        disableUrl: false,
        fluxerMessageFormat: "normal",
        fluxerWebhookUrl: "https://fluxer.test/hook",
        fluxerUsername: "",
        fluxerPrefixMessage: "",
    },
    gorush: {
        gorushDeviceToken: "token",
        gorushServerURL: "https://gorush.test",
        gorushTitle: "",
        gorushRetry: "",
        gorushTopic: "",
    },
    gotify: {
        gotifyPriority: 8,
        gotifyapplicationToken: "token",
        gotifyserverurl: "https://gotify.test/",
    },
    gtxmessaging: {
        gtxMessagingApiKey: "key",
        gtxMessagingFrom: "sender",
        gtxMessagingTo: "+100",
    },
    line: {
        lineChannelAccessToken: "token",
        lineUserID: "user",
    },
    lunasea: {
        lunaseaTarget: "device",
        lunaseaDevice: "device",
    },
    matrix: {
        homeserverUrl: "https://matrix.test",
        internalRoomId: "!room:matrix.test",
        accessToken: "token",
    },
    mattermost: {
        mattermostWebhookUrl: "https://mattermost.test/hook",
        mattermostusername: "",
        mattermosticonurl: "",
        mattermosticonemo: "",
        mattermostchannel: "",
    },
    max: {
        maxApiUrl: "https://platform-api.max.ru",
        maxTemplateFormat: "plain",
        maxBotToken: "token",
        maxChatID: "chat",
    },
    nextcloudtalk: {
        host: "https://nextcloud.test",
        conversationToken: "conversation",
        botSecret: "secret",
    },
    notifery: {
        notiferyApiKey: "key",
        notiferyTitle: "",
        notiferyGroup: "",
    },
    ntfy: {
        ntfyserverurl: "https://ntfy.sh",
        ntfyPriority: 5,
        ntfyPriorityDown: 5,
        ntfyAuthenticationMethod: "none",
        ntfyUseTemplate: false,
        ntfytopic: "topic",
        ntfyIcon: "",
        ntfyCall: "",
    },
    octopush: {
        octopushAPIKey: "key",
        octopushLogin: "login",
        octopushPhoneNumber: "+100",
        octopushSenderName: "",
    },
    promosms: {
        promosmsLogin: "login",
        promosmsPassword: "password",
        promosmsPhoneNumber: "100",
        promosmsSenderName: "",
    },
    pumble: {
        webhookURL: "https://pumble.test/hook",
    },
    pushbullet: {
        pushbulletAccessToken: "token",
    },
    pushover: {
        pushoveruserkey: "user",
        pushoverapptoken: "token",
        pushoverdevice: "",
        pushovertitle: "",
        pushoverttl: "",
    },
    pushy: {
        pushyAPIKey: "key",
        pushyToken: "token",
    },
    "rocket.chat": {
        rocketwebhookURL: "https://rocket.test/hook",
        rocketusername: "",
        rocketiconemo: "",
        rocketchannel: "",
    },
    serwersms: {
        serwersmsUsername: "user",
        serwersmsPassword: "pass",
        serwersmsPhoneNumber: "100",
        serwersmsSenderName: "",
    },
    signal: {
        signalURL: "https://signal.test/v2/send",
        signalNumber: "+100",
        signalRecipients: "+200, +300",
    },
    slack: {
        slackIncludeGroupName: true,
        slackwebhookURL: "https://slack.test/hook",
        slackusername: "",
        slackiconemo: "",
        slackchannel: "",
    },
    smsc: {
        smscLogin: "login",
        smscPassword: "password",
        smscToNumber: "10000000000",
        smscSenderName: "",
    },
    smsir: {
        smsirNumber: "9123456789,09987654321",
        smsirApiKey: "key",
        smsirTemplate: "42",
    },
    squadcast: {
        squadcastWebhookURL: "https://squadcast.test/hook",
    },
    stackfield: {
        stackfieldwebhookURL: "https://stackfield.test/hook",
    },
    teams: {
        webhookUrl: "https://teams.test/hook",
    },
    telegram: {
        telegramServerUrl: "https://api.telegram.org",
        telegramBotToken: "token",
        telegramChatID: "chat",
        telegramMessageThreadID: "",
    },
    telnyx: {
        telnyxApiKey: "key",
        telnyxPhoneNumber: "+100",
        telnyxToNumber: "+200",
        telnyxMessagingProfileId: "",
    },
    threema: {
        threemaRecipientType: "identity",
        threemaRecipient: "RECIPIEN",
        threemaSenderIdentity: "*SENDER1",
        threemaSecret: "secret",
    },
    twilio: {
        twilioAccountSID: "sid",
        twilioApiKey: "",
        twilioMessagingServiceSID: "",
        twilioAuthToken: "token",
        twilioFromNumber: "+100",
        twilioToNumber: "+200",
    },
    waha: {
        wahaApiUrl: "https://waha.test/",
        wahaApiKey: "",
        wahaSession: "default",
        wahaChatId: "100",
    },
    webhook: {
        webhookContentType: "json",
        httpMethod: "post",
        webhookURL: "https://webhook.test/hook",
    },
    whapi: {
        whapiApiUrl: "",
        whapiAuthToken: "token",
        whapiRecipient: "100",
    },
} satisfies Record<string, Fields>;

/**
 * What the form stores for each provider if only the required fields have a value: the other settings have their
 * defaults, and a text that was typed and deleted again is empty.
 */
export const formSettings = new Map(
    Object.entries(providers).map(([name, settings]): [string, Fields] => [name, { ...common, ...settings }])
);
