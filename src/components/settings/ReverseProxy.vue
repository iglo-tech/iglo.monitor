<template>
    <div>
        <h4 class="mt-4">Cloudflare Tunnel</h4>

        <div class="my-3">
            <div>
                cloudflared:
                <span v-if="installed === true" class="text-primary">{{ $t("Installed") }}</span>
                <span v-else-if="installed === false" class="text-danger">{{ $t("Not installed") }}</span>
            </div>

            <div>
                {{ $t("Status") }}:
                <span v-if="running" class="text-primary">{{ $t("Running") }}</span>
                <span v-else-if="!running" class="text-danger">{{ $t("Not running") }}</span>
            </div>

            <div v-if="errorMessage" class="mt-3">
                {{ $t("Message:") }}
                <textarea v-model="errorMessage" class="form-control" readonly></textarea>
            </div>

            <i18n-t v-if="installed === false" tag="p" keypath="wayToGetCloudflaredURL">
                <a
                    href="https://developers.cloudflare.com/cloudflare-one/connections/connect-apps/install-and-setup/installation/"
                    target="_blank"
                >
                    {{ $t("cloudflareWebsite") }}
                </a>
            </i18n-t>
        </div>

        <!-- If installed show token input -->
        <div v-if="installed" class="mb-2">
            <div class="mb-4">
                <label class="form-label" for="cloudflareTunnelToken">Cloudflare Tunnel {{ $t("Token") }}</label>
                <HiddenInput
                    id="cloudflareTunnelToken"
                    v-model="cloudflareTunnelToken"
                    autocomplete="new-password"
                    :readonly="running"
                />
                <div class="form-text">
                    <div v-if="cloudflareTunnelToken" class="mb-3">
                        <span v-if="!running" class="remove-token" @click="removeToken">{{ $t("Remove Token") }}</span>
                    </div>

                    {{ $t("Don't know how to get the token? Please read the guide:") }}
                    <br />
                    <a
                        href="https://github.com/iglo-tech/iglo.monitor/blob/main/docs/operations.md#cloudflare-tunnel"
                        target="_blank"
                    >
                        https://github.com/iglo-tech/iglo.monitor/blob/main/docs/operations.md#cloudflare-tunnel
                    </a>
                </div>
            </div>

            <div>
                <button v-if="!running" class="btn btn-primary" type="submit" @click="start">
                    {{ $t("Start") }} cloudflared
                </button>

                <button v-if="running" class="btn btn-danger" type="submit" @click="$refs.confirmStop.show()">
                    {{ $t("Stop") }} cloudflared
                </button>

                <Confirm
                    ref="confirmStop"
                    btn-style="btn-danger"
                    :yes-text="$t('Stop') + ' cloudflared'"
                    :no-text="$t('Cancel')"
                    @yes="stop"
                >
                    {{
                        $t(
                            "The current connection may be lost if you are currently connecting via Cloudflare Tunnel. Are you sure want to stop it? Type your current password to confirm it."
                        )
                    }}

                    <p class="mt-2">{{ $t("disableCloudflaredNoAuthMsg") }}</p>

                    <div v-if="!settings.disableAuth" class="mt-3">
                        <label for="current-password2" class="form-label">
                            {{ $t("Current Password") }}
                        </label>
                        <input
                            id="current-password2"
                            v-model="currentPassword"
                            type="password"
                            class="form-control"
                            required
                        />
                    </div>
                </Confirm>
            </div>
        </div>

        <h4 class="mt-4">{{ $t("Other Software") }}</h4>
        <div>
            {{ $t("For example: nginx, Apache and Traefik.") }}
            <br />
            {{ $t("Please read") }}
            <a
                href="https://github.com/iglo-tech/iglo.monitor/blob/main/docs/operations.md#reverse-proxy"
                target="_blank"
            >
                https://github.com/iglo-tech/iglo.monitor/blob/main/docs/operations.md#reverse-proxy
            </a>
            .
        </div>

        <h4 class="my-4">{{ $t("HTTP Headers") }}</h4>
        <div class="my-3" role="radiogroup" aria-labelledby="trust-proxy-heading">
            <div id="trust-proxy-heading" class="form-label">
                {{ $t("Trust Proxy") }}
            </div>
            <div class="form-check">
                <input
                    id="trustProxyYes"
                    v-model="settings.trustProxy"
                    class="form-check-input"
                    type="radio"
                    name="trustProxy"
                    :value="true"
                    required
                />
                <label class="form-check-label" for="trustProxyYes">
                    {{ $t("Yes") }}
                </label>
            </div>
            <div class="form-check">
                <input
                    id="trustProxyNo"
                    v-model="settings.trustProxy"
                    class="form-check-input"
                    type="radio"
                    name="trustProxy"
                    :value="false"
                    required
                />
                <label class="form-check-label" for="trustProxyNo">
                    {{ $t("No") }}
                </label>
            </div>

            <div class="form-text">
                {{ $t("trustProxyDescription") }}
            </div>
        </div>

        <div>
            <button class="btn btn-primary" type="submit" @click="saveSettings()">
                {{ $t("Save") }}
            </button>
        </div>
    </div>
</template>

<script>
import HiddenInput from "@/components/HiddenInput.vue";
import Confirm from "@/components/Confirm.vue";

const prefix = "cloudflared_";

export default {
    components: {
        HiddenInput,
        Confirm,
    },
    computed: {
        settings() {
            return this.$parent.$parent.$parent.settings;
        },
        saveSettings() {
            return this.$parent.$parent.$parent.saveSettings;
        },
        settingsLoaded() {
            return this.$parent.$parent.$parent.settingsLoaded;
        },
        // Proxy cloudflared store fields. They cannot be returned from data()
        // because appStore is a mixin computed and is unavailable during data().
        cloudflareTunnelToken: {
            get() {
                return this.appStore.cloudflared.cloudflareTunnelToken;
            },
            set(value) {
                this.appStore.cloudflared.cloudflareTunnelToken = value;
            },
        },
        installed() {
            return this.appStore.cloudflared.installed;
        },
        running() {
            return this.appStore.cloudflared.running;
        },
        message() {
            return this.appStore.cloudflared.message;
        },
        errorMessage: {
            get() {
                return this.appStore.cloudflared.errorMessage;
            },
            set(value) {
                this.appStore.cloudflared.errorMessage = value;
            },
        },
        currentPassword: {
            get() {
                return this.appStore.cloudflared.currentPassword;
            },
            set(value) {
                this.appStore.cloudflared.currentPassword = value;
            },
        },
    },
    created() {
        this.appStore.getSocket().emit(prefix + "join");
    },
    unmounted() {
        this.appStore.getSocket().emit(prefix + "leave");
    },
    methods: {
        /**
         * Start the Cloudflare tunnel
         * @returns {void}
         */
        start() {
            this.appStore.getSocket().emit(prefix + "start", this.cloudflareTunnelToken);
        },
        /**
         * Stop the Cloudflare tunnel
         * @returns {void}
         */
        stop() {
            this.appStore.getSocket().emit(prefix + "stop", this.currentPassword, (res) => {
                this.appStore.toastRes(res);
            });
        },
        /**
         * Remove the token for the Cloudflare tunnel
         * @returns {void}
         */
        removeToken() {
            this.appStore.getSocket().emit(prefix + "removeToken");
            this.cloudflareTunnelToken = "";
        },
    },
};
</script>

<style lang="scss" scoped>
.remove-token {
    text-decoration: underline;
    cursor: pointer;
}
</style>
