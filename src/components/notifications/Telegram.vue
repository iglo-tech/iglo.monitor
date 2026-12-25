<template>
    <div class="mb-3">
        <label for="telegram-bot-token" class="form-label">{{ $t("Bot Token") }}</label>
        <HiddenInput
            id="telegram-bot-token"
            v-model="$parent.notification.telegramBotToken"
            :required="true"
            autocomplete="new-password"
        ></HiddenInput>
        <i18n-t tag="div" keypath="wayToGetTelegramToken" class="form-text">
            <a href="https://t.me/BotFather" target="_blank">https://t.me/BotFather</a>
        </i18n-t>
    </div>

    <div class="mb-3">
        <label for="telegram-chat-id" class="form-label">{{ $t("Chat ID") }}</label>

        <div class="input-group mb-3">
            <input
                id="telegram-chat-id"
                v-model="$parent.notification.telegramChatID"
                type="text"
                class="form-control"
                required
            />
            <button
                v-if="$parent.notification.telegramBotToken"
                class="btn btn-outline-secondary"
                type="button"
                @click="autoGetTelegramChatID"
            >
                {{ $t("Auto Get") }}
            </button>
        </div>

        <div class="form-text">
            {{ $t("supportTelegramChatID") }}

            <p style="margin-top: 8px">
                {{ $t("wayToGetTelegramChatID") }}
            </p>

            <p style="margin-top: 8px">
                <a :href="telegramGetUpdatesURL('withToken')" target="_blank" style="word-break: break-word">
                    {{ telegramGetUpdatesURL("masked") }}
                </a>
            </p>
        </div>

        <label for="telegram-message-thread-id" class="form-label">{{ $t("telegramMessageThreadID") }}</label>
        <input
            id="telegram-message-thread-id"
            v-model="$parent.notification.telegramMessageThreadID"
            type="text"
            class="form-control"
        />
        <p class="form-text">{{ $t("telegramMessageThreadIDDescription") }}</p>

        <label for="telegram-server-url" class="form-label">{{ $t("telegramServerUrl") }}</label>
        <input
            id="telegram-server-url"
            v-model="$parent.notification.telegramServerUrl"
            type="text"
            class="form-control"
        />
        <div class="form-text">
            <i18n-t keypath="telegramServerUrlDescription">
                <a href="https://core.telegram.org/bots/api#using-a-local-bot-api-server" target="_blank">
                    {{ $t("here") }}
                </a>
                <a href="https://api.telegram.org" target="_blank">https://api.telegram.org</a>
            </i18n-t>
        </div>
    </div>

    <div class="mb-3">
        <div class="form-check form-switch">
            <input
                id="telegram-use-template"
                v-model="$parent.notification.telegramUseTemplate"
                class="form-check-input"
                type="checkbox"
            />
            <label for="telegram-use-template" class="form-check-label">{{ $t("telegramUseTemplate") }}</label>
        </div>

        <div class="form-text">
            {{ $t("telegramUseTemplateDescription") }}
        </div>
    </div>

    <template v-if="$parent.notification.telegramUseTemplate">
        <div class="mb-3">
            <label class="form-label" for="telegram-message-parse-mode">{{ $t("Message Format") }}</label>
            <select
                id="telegram-message-parse-mode"
                v-model="$parent.notification.telegramTemplateParseMode"
                class="form-select"
                required
            >
                <option value="plain">{{ $t("Plain Text") }}</option>
                <option value="HTML">HTML</option>
                <option value="MarkdownV2">MarkdownV2</option>
            </select>
            <i18n-t tag="p" keypath="telegramTemplateFormatDescription" class="form-text">
                <a href="https://core.telegram.org/bots/api#formatting-options" target="_blank">
                    {{ $t("documentation") }}
                </a>
            </i18n-t>

            <label class="form-label" for="telegram-message-template">{{ $t("Message Template") }}</label>
            <TemplatedField
                as="textarea"
                id="telegram-message-template"
                v-model="$parent.notification.telegramTemplate"
                :required="true"
                :placeholder="telegramTemplatedTextareaPlaceholder"
            ></TemplatedField>
        </div>
    </template>

    <div class="mb-3">
        <div class="form-check form-switch">
            <input
                id="telegram-send-silently"
                v-model="$parent.notification.telegramSendSilently"
                class="form-check-input"
                type="checkbox"
            />
            <label for="telegram-send-silently" class="form-check-label">{{ $t("telegramSendSilently") }}</label>
        </div>

        <div class="form-text">
            {{ $t("telegramSendSilentlyDescription") }}
        </div>
    </div>

    <div class="mb-3">
        <div class="form-check form-switch">
            <input
                id="telegram-protect-content"
                v-model="$parent.notification.telegramProtectContent"
                class="form-check-input"
                type="checkbox"
            />
            <label for="telegram-protect-content" class="form-check-label">{{ $t("telegramProtectContent") }}</label>
        </div>

        <div class="form-text">
            {{ $t("telegramProtectContentDescription") }}
        </div>
    </div>
</template>

<script>
import { i18n } from "@/i18n";
import HiddenInput from "@/components/HiddenInput.vue";
import TemplatedField from "@/components/TemplatedField.vue";

export default {
    components: {
        HiddenInput,
        TemplatedField,
    },
    computed: {
        telegramTemplatedTextareaPlaceholder() {
            return this.$t("Example:", [
                `
iglo.monitor Alert{% if monitorJSON %} - {{ monitorJSON['name'] }}{% endif %}

{{ msg }}
                `,
            ]);
        },
    },
    mounted() {
        this.$parent.notification.telegramServerUrl ||= "https://api.telegram.org";
    },
    methods: {
        /**
         * Get the URL for telegram updates
         * @param {string} mode Should the token be masked?
         * @returns {string} formatted URL
         */
        telegramGetUpdatesURL(mode = "masked") {
            let token = `<${this.$t("YOUR BOT TOKEN HERE")}>`;

            if (this.$parent.notification.telegramBotToken) {
                if (mode === "withToken") {
                    token = this.$parent.notification.telegramBotToken;
                } else if (mode === "masked") {
                    token = "*".repeat(this.$parent.notification.telegramBotToken.length);
                }
            }

            return `${this.$parent.notification.telegramServerUrl}/bot${token}/getUpdates`;
        },

        /**
         * Get the telegram chat ID
         * @returns {Promise<void>}
         * @throws The chat ID could not be found
         */
        async autoGetTelegramChatID() {
            try {
                const res = await fetch(this.telegramGetUpdatesURL("withToken"));
                if (!res.ok) {
                    throw new Error(`Request failed with status ${res.status}`);
                }
                let data = await res.json();

                if (data.result.length >= 1) {
                    let update = data.result[data.result.length - 1];

                    if (update.channel_post) {
                        this.$parent.notification.telegramChatID = update.channel_post.chat.id;
                    } else if (update.message) {
                        this.$parent.notification.telegramChatID = update.message.chat.id;
                    } else {
                        throw new Error(i18n.global.t("chatIDNotFound"));
                    }
                } else {
                    throw new Error(i18n.global.t("chatIDNotFound"));
                }
            } catch (error) {
                this.appStore.toastError(error.message);
            }
        },
    },
};
</script>

<style lang="scss" scoped>
textarea {
    min-height: 150px;
}
</style>
