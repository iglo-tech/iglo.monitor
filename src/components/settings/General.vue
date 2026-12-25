<template>
    <div>
        <form class="my-4" autocomplete="off" @submit.prevent="saveGeneral">
            <!-- Client side Timezone -->
            <div class="mb-4">
                <label for="timezone" class="form-label">
                    {{ $t("Display Timezone") }}
                </label>
                <select id="timezone" v-model="userTimezone" class="form-select">
                    <option value="auto">{{ $t("Auto") }}: {{ guessTimezone }}</option>
                    <option v-for="(timezone, index) in timezoneList" :key="index" :value="timezone.value">
                        {{ timezone.name }}
                    </option>
                </select>
            </div>

            <!-- Server Timezone -->
            <div class="mb-4">
                <label for="serverTimezone" class="form-label">
                    {{ $t("Server Timezone") }}
                </label>
                <select
                    id="serverTimezone"
                    v-model="serverTimezone"
                    class="form-select"
                    :disabled="serverInfo.isServerTimezoneFromEnvironment"
                    :aria-describedby="serverInfo.isServerTimezoneFromEnvironment ? 'serverTimezoneHelp' : undefined"
                >
                    <option value="UTC">UTC</option>
                    <option v-if="unlistedServerTimezone" :value="unlistedServerTimezone">
                        {{ unlistedServerTimezone }}
                    </option>
                    <option v-for="(timezone, index) in timezoneList" :key="index" :value="timezone.value">
                        {{ timezone.name }}
                    </option>
                </select>
                <div v-if="serverInfo.isServerTimezoneFromEnvironment" id="serverTimezoneHelp" class="form-text">
                    {{ $t("serverTimezoneFromEnvironment", ["TZ"]) }}
                </div>
            </div>

            <div v-if="timezoneWithoutJobs" class="alert alert-warning rounded-3" role="alert">
                {{
                    serverInfo.isServerTimezoneFromEnvironment
                        ? $t("environmentTimezoneWithoutJobs", [timezoneWithoutJobs, "TZ"])
                        : $t("timezoneWithoutJobs", [timezoneWithoutJobs])
                }}
            </div>

            <!-- Primary Base URL -->
            <div class="mb-4">
                <label class="form-label" for="primaryBaseURL">
                    {{ $t("Primary Base URL") }}
                </label>

                <div class="input-group mb-3">
                    <input
                        id="primaryBaseURL"
                        v-model="settings.primaryBaseURL"
                        class="form-control"
                        name="primaryBaseURL"
                        placeholder="https://"
                        pattern="https?://.+"
                        autocomplete="new-password"
                    />
                    <button class="btn btn-outline-primary" type="button" @click="autoGetPrimaryBaseURL">
                        {{ $t("Auto Get") }}
                    </button>
                </div>

                <div class="form-text"></div>
            </div>

            <!-- Steam API Key -->
            <div class="mb-4">
                <label class="form-label" for="steamAPIKey">
                    {{ $t("Steam API Key") }}
                </label>
                <HiddenInput id="steamAPIKey" v-model="settings.steamAPIKey" autocomplete="new-password" />
                <i18n-t tag="div" keypath="steamApiKeyDescriptionAt" class="form-text">
                    <template #url>
                        <a href="https://steamcommunity.com/dev" target="_blank">https://steamcommunity.com/dev</a>
                    </template>
                </i18n-t>
            </div>

            <!-- Globalping API Token -->
            <div class="mb-4">
                <label class="form-label" for="globalpingApiToken">
                    {{ $t("Globalping API Token") }}
                </label>
                <HiddenInput
                    id="globalpingApiToken"
                    v-model="settings.globalpingApiToken"
                    autocomplete="new-password"
                />
                <i18n-t keypath="globalpingApiTokenDescription" tag="div" class="form-text">
                    <a href="https://dash.globalping.io" target="_blank">https://dash.globalping.io</a>
                </i18n-t>
            </div>

            <!-- DNS Cache (nscd) -->
            <div v-if="appStore.info.isContainer" class="mb-4" role="radiogroup" aria-labelledby="nscd-heading">
                <div id="nscd-heading" class="form-label">
                    {{ $t("enableNSCD") }}
                </div>

                <div class="form-check">
                    <input
                        id="nscdEnable"
                        v-model="settings.nscd"
                        class="form-check-input"
                        type="radio"
                        name="nscd"
                        :value="true"
                        required
                    />
                    <label class="form-check-label" for="nscdEnable">
                        {{ $t("Enable") }}
                    </label>
                </div>

                <div class="form-check">
                    <input
                        id="nscdDisable"
                        v-model="settings.nscd"
                        class="form-check-input"
                        type="radio"
                        name="nscd"
                        :value="false"
                        required
                    />
                    <label class="form-check-label" for="nscdDisable">
                        {{ $t("Disable") }}
                    </label>
                </div>
            </div>

            <!-- Chrome Executable -->
            <div class="mb-4">
                <label class="form-label" for="chromeExecutable">
                    {{ $t("chromeExecutable") }}
                </label>

                <div class="input-group mb-3">
                    <input
                        id="chromeExecutable"
                        v-model="settings.chromeExecutable"
                        class="form-control"
                        name="chromeExecutable"
                        :placeholder="$t('chromeExecutableAutoDetect')"
                    />
                    <button class="btn btn-outline-primary" type="button" @click="testChrome">
                        {{ $t("Test") }}
                    </button>
                </div>

                <div class="form-text">
                    {{ $t("chromeExecutableDescription") }}
                </div>
            </div>

            <!-- Save Button -->
            <div>
                <button class="btn btn-primary" type="submit">
                    {{ $t("Save") }}
                </button>
            </div>
        </form>
    </div>
</template>

<script>
import HiddenInput from "@/components/HiddenInput.vue";
import dayjs from "dayjs";
import { cronTimezone } from "@/util/cron-timezone";
import { timezoneList } from "@/util-frontend";
import { useDatetime } from "@/composables/useDatetime";

export default {
    components: {
        HiddenInput,
    },

    setup() {
        return useDatetime();
    },

    data() {
        return {
            timezoneList: timezoneList(),
        };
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
        /** @returns {{ serverTimezone?: string, isServerTimezoneFromEnvironment?: boolean }} What the server reports */
        serverInfo() {
            return this.appStore.info;
        },
        /** The timezone in use if the environment sets it, or else the stored one, which can be changed. */
        serverTimezone: {
            get() {
                const { isServerTimezoneFromEnvironment, serverTimezone } = this.serverInfo;
                return isServerTimezoneFromEnvironment ? serverTimezone : this.settings.serverTimezone;
            },
            /** @param {string} timezone */
            set(timezone) {
                this.settings.serverTimezone = timezone;
            },
        },
        /** A timezone that the list does not have, such as an offset. */
        unlistedServerTimezone() {
            const { serverTimezone } = this;
            const isListed =
                serverTimezone === "UTC" || this.timezoneList.some(({ value }) => value === serverTimezone);
            return isListed ? null : serverTimezone;
        },
        /** The timezone in use, if the background jobs of the server cannot run in it. */
        timezoneWithoutJobs() {
            const { serverTimezone } = this.serverInfo;
            return serverTimezone && cronTimezone(serverTimezone) === null ? serverTimezone : null;
        },
        guessTimezone() {
            return dayjs.tz.guess();
        },
    },

    methods: {
        /**
         * Save the settings
         * @returns {void}
         */
        saveGeneral() {
            localStorage.timezone = this.userTimezone;
            this.saveSettings();
        },
        /**
         * Get the base URL of the application
         * @returns {void}
         */
        autoGetPrimaryBaseURL() {
            this.settings.primaryBaseURL = location.protocol + "//" + location.host;
        },
        /**
         * Test the chrome executable
         * @returns {void}
         */
        testChrome() {
            const { appStore } = this;
            appStore.getSocket().emit("testChrome", this.settings.chromeExecutable, (res) => {
                appStore.toastRes(res);
            });
        },
    },
};
</script>
