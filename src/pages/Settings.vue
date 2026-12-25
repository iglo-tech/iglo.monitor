<template>
    <div>
        <div v-if="isMobile" class="shadow-box mb-3">
            <router-link to="/maintenance" class="nav-link">
                <app-icon icon="wrench" />
                {{ $t("Maintenance") }}
            </router-link>
        </div>

        <h1 v-show="show" class="mb-3">
            {{ $t("Settings") }}
        </h1>

        <div class="shadow-box shadow-box-settings">
            <div class="row">
                <div v-if="showSubMenu" class="settings-menu col-lg-3 col-md-5">
                    <router-link v-for="(item, key) in subMenus" :key="key" :to="`/settings/${key}`">
                        <div class="menu-item">
                            {{ item.title }}
                        </div>
                    </router-link>

                    <!-- Logout Button -->
                    <a
                        v-if="isMobile && $root.loggedIn && $root.socket.token !== 'autoLogin'"
                        class="logout"
                        @click.prevent="$root.logout"
                    >
                        <div class="menu-item">
                            <app-icon icon="sign-out-alt" />
                            {{ $t("Logout") }}
                        </div>
                    </a>
                </div>
                <div class="settings-content col-lg-9 col-md-7">
                    <div v-if="currentPage" class="settings-content-header">
                        {{ subMenus[currentPage].title }}
                    </div>
                    <div class="mx-3">
                        <router-view v-slot="{ Component }">
                            <transition name="slide-fade" appear>
                                <component :is="Component" />
                            </transition>
                        </router-view>
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>

<script>
import { useRoute } from "vue-router";
import { useMobile } from "@/composables/useMobile";

/**
 * @param {Record<string, unknown>} settings
 * @returns {Record<string, string>} Each value as JSON, to compare lists too
 */
function settingsAsJSON(settings) {
    return Object.fromEntries(Object.entries(settings).map(([key, value]) => [key, JSON.stringify(value)]));
}

export default {
    setup() {
        return useMobile();
    },
    data() {
        return {
            show: true,
            /** @type {Record<string, unknown>} */
            settings: {},
            /**
             * The settings as they were loaded, each as JSON, to find out what was changed since.
             * @type {Record<string, string>}
             */
            loadedSettings: {},
            /**
             * The settings as the last save or load left them, each as JSON, to keep what was edited since.
             * @type {Record<string, string>}
             */
            untouchedSettings: {},
            /**
             * What the server has stored is not known for these keys. Each has the number of the last save that sent
             * it, or 0 once that save was answered and only the next load is missing.
             * @type {Record<string, number>}
             */
            unconfirmed: {},
            saves: 0,
            loads: 0,
            settingsLoaded: false,
        };
    },

    computed: {
        currentPage() {
            let pathSplit = useRoute().path.split("/");
            let pathEnd = pathSplit[pathSplit.length - 1];
            if (!pathEnd || pathEnd === "settings") {
                return null;
            }
            return pathEnd;
        },

        showSubMenu() {
            if (this.isMobile) {
                return !this.currentPage;
            } else {
                return true;
            }
        },

        subMenus() {
            return {
                general: {
                    title: this.$t("General"),
                },
                appearance: {
                    title: this.$t("Appearance"),
                },
                notifications: {
                    title: this.$t("Notifications"),
                },
                "reverse-proxy": {
                    title: this.$t("Reverse Proxy"),
                },
                tags: {
                    title: this.$t("Tags"),
                },
                "monitor-history": {
                    title: this.$t("Monitor History"),
                },
                "docker-hosts": {
                    title: this.$t("Docker Hosts"),
                },
                "remote-browsers": {
                    title: this.$t("Remote Browsers"),
                },
                security: {
                    title: this.$t("Security"),
                },
                "api-keys": {
                    title: this.$t("API Keys"),
                },
                proxies: {
                    title: this.$t("Proxies"),
                },
                about: {
                    title: this.$t("About"),
                },
            };
        },
    },

    watch: {
        isMobile() {
            this.loadGeneralPage();
        },
    },

    mounted() {
        this.loadSettings();
        this.loadGeneralPage();
    },

    methods: {
        /**
         * Load the general settings page
         * For desktop only, on mobile do nothing
         * @returns {void}
         */
        loadGeneralPage() {
            if (!this.currentPage && !this.isMobile) {
                this.$router.push("/settings/general");
            }
        },

        /**
         * Load the settings from the server. What was edited since the last save, or is still being saved, stays.
         * @returns {void}
         */
        loadSettings() {
            const load = ++this.loads;
            this.$root.getSocket().emit("getSettings", (res) => {
                if (load !== this.loads) {
                    return;
                }
                const settings = res.data;

                if (settings.checkUpdate === undefined) {
                    settings.checkUpdate = true;
                }

                if (settings.nscd === undefined) {
                    settings.nscd = true;
                }

                if (settings.keepDataPeriodDays === undefined) {
                    // The cleanup of the server stores this value if there is none.
                    settings.keepDataPeriodDays = 365;
                }

                if (settings.tlsExpiryNotifyDays === undefined) {
                    settings.tlsExpiryNotifyDays = [7, 14, 21];
                }

                if (settings.domainExpiryNotifyDays === undefined) {
                    settings.domainExpiryNotifyDays = [7, 14, 21];
                }

                if (settings.trustProxy === undefined) {
                    settings.trustProxy = false;
                }

                const kept = Object.entries(this.settings).filter(
                    ([key, value]) => this.unconfirmed[key] > 0 || JSON.stringify(value) !== this.untouchedSettings[key]
                );
                this.loadedSettings = settingsAsJSON(settings);
                // A save that was answered after this load began has started another one.
                this.unconfirmed = Object.fromEntries(Object.entries(this.unconfirmed).filter(([, save]) => save > 0));
                this.untouchedSettings = {
                    ...settingsAsJSON(settings),
                    ...Object.fromEntries(kept.map(([key]) => [key, this.untouchedSettings[key]])),
                };
                this.settings = { ...settings, ...Object.fromEntries(kept) };
                this.settingsLoaded = true;
            });
        },

        /**
         * Callback for saving settings
         * @callback saveSettingsCB
         * @param {object} res Result of operation
         * @returns {void}
         */

        /**
         * The settings that this page may save. While the environment sets the server timezone, its field is locked.
         * @returns {Record<string, unknown>} A copy without the locked setting
         */
        savableSettings() {
            const { serverTimezone, ...others } = this.settings;
            return this.appStore.info.isServerTimezoneFromEnvironment ? others : { serverTimezone, ...others };
        },

        /**
         * Save the settings that were changed. Another tab can have changed the other ones in the meantime.
         * @param {saveSettingsCB} callback Callback for socket response
         * @param {string} currentPassword Only need for disableAuth to true
         * @returns {void}
         */
        saveSettings(callback, currentPassword) {
            let valid = this.validateSettings();
            if (valid.success) {
                this.untouchedSettings = settingsAsJSON(this.settings);
                const changed = Object.fromEntries(
                    Object.entries(this.savableSettings()).filter(
                        ([key]) => key in this.unconfirmed || this.untouchedSettings[key] !== this.loadedSettings[key]
                    )
                );
                const save = ++this.saves;
                for (const key of Object.keys(changed)) {
                    this.unconfirmed[key] = save;
                }
                this.$root.getSocket().emit("setSettings", changed, currentPassword, (res) => {
                    for (const key of Object.keys(this.unconfirmed)) {
                        if (this.unconfirmed[key] === save) {
                            this.unconfirmed[key] = 0;
                        }
                    }
                    this.$root.toastRes(res);
                    this.loadSettings();

                    if (callback) {
                        callback();
                    }
                });
            } else {
                this.$root.toastError(valid.msg);
            }
        },

        /**
         * Ensure settings are valid
         * @returns {object} Contains success state and error msg
         */
        validateSettings() {
            if (this.settings.keepDataPeriodDays < 0) {
                return {
                    success: false,
                    msg: this.$t("dataRetentionTimeError"),
                };
            }
            return {
                success: true,
                msg: "",
            };
        },
    },
};
</script>

<style lang="scss" scoped>
@import "../assets/vars.scss";

.shadow-box-settings {
    padding: 20px;
    min-height: calc(100vh - 155px);
}

footer {
    color: $secondary-text;
    font-size: 13px;
    margin-top: 20px;
    padding-bottom: 30px;
    text-align: center;
}

.settings-menu {
    a {
        text-decoration: none !important;
    }

    .menu-item {
        border-radius: 10px;
        margin: 0.5em;
        padding: 0.7em 1em;
        cursor: pointer;
        border-left-width: 0;
        transition: all ease-in-out 0.1s;
    }

    .menu-item:hover {
        background: $highlight-white;

        .dark & {
            background: $dark-header-bg;
        }
    }

    .active .menu-item {
        background: $highlight-white;
        border-left: 4px solid $primary;
        border-top-left-radius: 0;
        border-bottom-left-radius: 0;

        .dark & {
            background: $dark-header-bg;
        }
    }
}

.settings-content {
    .settings-content-header {
        width: calc(100% + 20px);
        border-bottom: 1px solid #dee2e6;
        border-radius: 0 10px 0 0;
        margin-top: -20px;
        margin-right: -20px;
        padding: 12.5px 1em;
        font-size: 26px;

        .dark & {
            background: $dark-header-bg;
            border-bottom: 0;
        }

        .mobile & {
            padding: 15px 0 0 0;

            .dark & {
                background-color: transparent;
            }
        }
    }
}

.logout {
    color: $danger !important;
}
</style>
