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
import { SettingsDraft } from "@/util/settings-draft";

export default {
    setup() {
        return useMobile();
    },
    data() {
        return {
            show: true,
            /** @type {import("@/util/settings-draft").Settings} */
            settings: {},
            draft: new SettingsDraft(),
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
        // The settings can have changed while there was no connection.
        "appStore.connectionLogins"() {
            this.loadSettings();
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
         * Load the settings from the server. What the user has edited and not saved yet stays.
         * @returns {void}
         */
        loadSettings() {
            const load = this.draft.beginLoad();
            this.$root.getSocket().emit("getSettings", (res) => {
                if (!res.ok) {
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

                this.settings = this.draft.endLoad(load, settings, this.settings);
                this.settingsLoaded = true;
            });
        },

        /**
         * The settings that this page may save. While the environment sets the server timezone, its field is locked.
         * @returns {import("@/util/settings-draft").Settings} A copy without the locked setting
         */
        savableSettings() {
            const { serverTimezone, ...others } = this.settings;
            return this.appStore.info.isServerTimezoneFromEnvironment ? others : { serverTimezone, ...others };
        },

        /**
         * Save the settings that were changed. Another tab can have changed the other ones in the meantime.
         * @returns {void}
         */
        saveSettings() {
            let valid = this.validateSettings();
            if (valid.success) {
                const save = this.draft.beginSave(this.savableSettings());
                this.sendSettings(save.changed, undefined, (res) => this.draft.endSave(save, res.ok));
            } else {
                this.$root.toastError(valid.msg);
            }
        },

        /**
         * Save these settings, whether they were changed or not, and load all of them again.
         * @param {import("@/util/settings-draft").Settings} settings What to save
         * @param {string | undefined} currentPassword Needed to turn the authentication off
         * @param {(res: { ok: boolean }) => void} onReply Runs when the server has answered, also if it refused
         * @returns {void}
         */
        sendSettings(settings, currentPassword, onReply) {
            this.$root.getSocket().emit("setSettings", settings, currentPassword, (res) => {
                onReply(res);
                this.$root.toastRes(res);
                this.loadSettings();
            });
        },

        /**
         * Ensure settings are valid
         * @returns {{ success: boolean, msg: string }} The message is empty if they are valid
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
