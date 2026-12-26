<template>
    <form @submit.prevent="submit">
        <div
            ref="modal"
            class="modal fade"
            tabindex="-1"
            data-bs-backdrop="static"
            v-on="{ 'hide.bs.modal': () => opening++ }"
        >
            <div class="modal-dialog">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title">
                            {{ $t("Add a Remote Browser") }}
                        </h5>
                        <button type="button" class="btn-close" data-bs-dismiss="modal" :aria-label="$t('Close')" />
                    </div>
                    <div class="modal-body">
                        <div class="mb-3">
                            <label for="remote-browser-name" class="form-label">{{ $t("Friendly Name") }}</label>
                            <input
                                id="remote-browser-name"
                                v-model="remoteBrowser.name"
                                type="text"
                                class="form-control"
                                required
                            />
                        </div>

                        <div class="mb-3">
                            <label for="remote-browser-url" class="form-label">{{ $t("URL") }}</label>
                            <input
                                id="remote-browser-url"
                                v-model="remoteBrowser.url"
                                type="text"
                                class="form-control"
                                required
                            />

                            <i18n-t tag="div" keypath="Example:" class="form-text mt-3">
                                <code>ws://chrome.browserless.io/playwright?token=YOUR-API-TOKEN</code>
                            </i18n-t>
                        </div>
                    </div>

                    <div class="modal-footer">
                        <button
                            v-if="id"
                            type="button"
                            class="btn btn-danger"
                            :disabled="processing"
                            @click="deleteConfirm"
                        >
                            {{ $t("Delete") }}
                        </button>
                        <button type="button" class="btn btn-warning" :disabled="processing" @click="test">
                            {{ $t("Test") }}
                        </button>
                        <button type="submit" class="btn btn-primary" :disabled="processing">
                            <div v-if="processing" class="spinner-border spinner-border-sm me-1"></div>
                            {{ $t("Save") }}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    </form>

    <Confirm
        ref="confirmDelete"
        btn-style="btn-danger"
        :yes-text="$t('Yes')"
        :no-text="$t('No')"
        @yes="deleteDockerHost"
    >
        {{ $t("deleteRemoteBrowserMessage") }}
    </Confirm>
</template>

<script>
import { request } from "@/composables/requests";
import { createModalPreservingFocus } from "@/util/modal-focus";
import Confirm from "@/components/Confirm.vue";

export default {
    components: {
        Confirm,
    },
    props: {},
    emits: ["added"],
    data() {
        return {
            modal: null,
            processing: false,
            /** Changes when the dialog opens or closes, so that a late reply leaves alone what the user did after it. */
            opening: 0,
            id: null,
            remoteBrowser: {
                name: "",
                url: "",
                // Do not set default value here, please scroll to show()
            },
        };
    },

    mounted() {
        this.modal = createModalPreservingFocus(this.$refs.modal);
    },
    methods: {
        /**
         * Unlocks the form, unless the dialog was closed or opened again since the request.
         * @param {number} opening The opening that sent the request
         * @returns {boolean} Whether the dialog still shows what was sent
         */
        unlock(opening) {
            const isCurrent = opening === this.opening;
            if (isCurrent) {
                this.processing = false;
            }
            return isCurrent;
        },

        /**
         * Unlocks the form after a reply, and closes it if the request succeeded.
         * @param {number} opening The opening that sent the request
         * @param {import("@/composables/requests").Reply} res Reply to the request
         * @returns {void}
         */
        finish(opening, res) {
            if (this.unlock(opening) && res.ok) {
                this.modal.hide();
            }
        },

        /**
         * Confirm deletion of docker host
         * @returns {void}
         */
        deleteConfirm() {
            this.modal.hide();
            this.$refs.confirmDelete.show();
        },

        /**
         * Show specified docker host
         * @param {number} remoteBrowserID ID of host to show
         * @returns {void}
         */
        show(remoteBrowserID) {
            this.opening++;
            this.processing = false;
            if (remoteBrowserID) {
                let found = false;

                this.id = remoteBrowserID;

                for (let n of this.appStore.remoteBrowserList) {
                    if (n.id === remoteBrowserID) {
                        this.remoteBrowser = n;
                        found = true;
                        break;
                    }
                }

                if (!found) {
                    this.appStore.toastError(this.$t("Remote Browser not found!"));
                }
            } else {
                this.id = null;
                this.remoteBrowser = {
                    name: "",
                    url: "",
                };
            }

            this.modal.show();
        },

        /**
         * Add docker host
         * @returns {void}
         */
        submit() {
            const { id, opening } = this;
            this.processing = true;
            request("addRemoteBrowser", [this.remoteBrowser, id], id ? "repeat" : "add").then((res) => {
                this.appStore.toastRes(res);
                // Emit added event, doesn't emit edit. The form selects the entry, unless the user has moved on.
                if (res.ok && !id && opening === this.opening) {
                    this.$emit("added", res.id);
                }
                this.finish(opening, res);
            });
        },

        /**
         * Test the docker host
         * @returns {void}
         */
        test() {
            const { opening } = this;
            this.processing = true;
            request("testRemoteBrowser", [this.remoteBrowser], "repeat").then((res) => {
                this.appStore.toastRes(res);
                this.unlock(opening);
            });
        },

        /**
         * Delete this docker host
         * @returns {void}
         */
        deleteDockerHost() {
            const { id, opening } = this;
            this.processing = true;
            request("deleteRemoteBrowser", [id], "repeat").then((res) => {
                this.appStore.toastRes(res);
                this.finish(opening, res);
            });
        },
    },
};
</script>

<style lang="scss" scoped>
@import "../assets/vars.scss";

.dark {
    .modal-dialog .form-text,
    .modal-dialog p {
        color: $dark-font-color;
    }
}
</style>
