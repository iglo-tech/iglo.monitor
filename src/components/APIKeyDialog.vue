<template>
    <form @submit.prevent="submit">
        <div
            ref="keyaddmodal"
            class="modal fade"
            tabindex="-1"
            data-bs-backdrop="static"
            @keydown.esc.capture="stayWhileProcessing"
        >
            <div class="modal-dialog">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title">
                            {{ $t("Add API Key") }}
                        </h5>
                        <button
                            :disabled="processing"
                            type="button"
                            class="btn-close"
                            data-bs-dismiss="modal"
                            :aria-label="$t('Close')"
                        />
                    </div>
                    <div class="modal-body">
                        <!-- Name -->
                        <div class="mb-3">
                            <label for="name" class="form-label">{{ $t("Name") }}</label>
                            <input id="name" v-model="key.name" type="text" class="form-control" required />
                        </div>

                        <!-- Expiry -->
                        <div class="my-3">
                            <label for="dp-input-api-key-expires" class="form-label">{{ $t("Expiry date") }}</label>
                            <div class="d-flex flex-row align-items-center">
                                <div class="col-6">
                                    <Datepicker
                                        uid="api-key-expires"
                                        v-model="key.expires"
                                        :dark="isDark"
                                        :monthChangeOnScroll="false"
                                        :minDate="minDate"
                                        format="yyyy-MM-dd HH:mm"
                                        modelType="yyyy-MM-dd HH:mm:ss"
                                        :required="!noExpire"
                                        :disabled="noExpire"
                                    />
                                </div>
                                <div class="col-6 ms-3">
                                    <div class="form-check mb-0">
                                        <input
                                            id="no-expire"
                                            v-model="noExpire"
                                            class="form-check-input"
                                            type="checkbox"
                                        />
                                        <label class="form-check-label" for="no-expire">{{ $t("Don't expire") }}</label>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                    <div class="modal-footer">
                        <button id="monitor-submit-btn" class="btn btn-primary" type="submit" :disabled="processing">
                            {{ $t("Generate") }}
                        </button>
                    </div>
                </div>
            </div>
        </div>
        <div ref="keymodal" class="modal fade" tabindex="-1" data-bs-backdrop="static">
            <div class="modal-dialog">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title">
                            {{ $t("Key Added") }}
                        </h5>
                        <button type="button" class="btn-close" data-bs-dismiss="modal" :aria-label="$t('Close')" />
                    </div>

                    <div class="modal-body">
                        <div class="mb-3">
                            {{ $t("apiKeyAddedMsg") }}
                        </div>
                        <div class="mb-3">
                            <label for="api-key-added" class="visually-hidden">{{ $t("API Key") }}</label>
                            <CopyableInput id="api-key-added" v-model="clearKey" disabled="disabled" />
                        </div>
                    </div>

                    <div class="modal-footer">
                        <button type="button" class="btn btn-primary" @click="hideKeyModal">
                            {{ $t("Continue") }}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    </form>
</template>

<script lang="ts">
import { createModalPreservingFocus } from "@/util/modal-focus";
import dayjs from "dayjs";
import Datepicker from "@vuepic/vue-datepicker";
import CopyableInput from "@/components/CopyableInput.vue";
import { useDatetime } from "@/composables/useDatetime";
import { useTheme } from "@/composables/useTheme";

export default {
    components: {
        CopyableInput,
        Datepicker,
    },
    props: {},
    setup() {
        return {
            ...useTheme(),
            ...useDatetime(),
        };
    },
    // emits: [ "added" ],
    data() {
        return {
            keyaddmodal: null,
            keyaddmodalShowing: false,
            keymodal: null,
            keymodalShowing: false,
            processing: false,
            key: {},
            clearKey: null,
            noExpire: false,
        };
    },

    computed: {
        minDate() {
            return this.date(dayjs()) + " 00:00";
        },
    },

    mounted() {
        this.keyaddmodal = createModalPreservingFocus(this.$refs.keyaddmodal);
        this.keymodal = createModalPreservingFocus(this.$refs.keymodal);
        this.$refs.keyaddmodal.addEventListener("show.bs.modal", () => (this.keyaddmodalShowing = true));
        this.$refs.keyaddmodal.addEventListener("shown.bs.modal", () => (this.keyaddmodalShowing = false));
        this.$refs.keymodal.addEventListener("show.bs.modal", () => (this.keymodalShowing = true));
        this.$refs.keymodal.addEventListener("shown.bs.modal", () => (this.keymodalShowing = false));
    },
    beforeUnmount() {
        this.keyaddmodal?.hide();
        this.keymodal?.hide();
        this.keyaddmodal?.dispose();
        this.keymodal?.dispose();
    },

    methods: {
        /**
         * Show modal
         * @returns {void}
         */
        show() {
            this.id = null;
            this.key = {
                name: "",
                expires: this.minDate,
                active: 1,
            };

            this.keyaddmodal.show();
        },

        /**
         * Keeps the dialog open until the reply, which is the only one with the key.
         * @param {KeyboardEvent} event The Escape key, which would close the dialog
         * @returns {void}
         */
        stayWhileProcessing(event: KeyboardEvent) {
            if (this.processing) {
                event.stopImmediatePropagation();
            }
        },

        /**
         * Submit data to server
         * @returns {Promise<void>}
         */
        async submit() {
            this.processing = true;

            if (this.noExpire) {
                this.key.expires = null;
            }

            this.appStore.addAPIKey(this.key, async (res) => {
                this.processing = false;
                if (res.ok) {
                    this.clearKey = res.key;
                    this.clearForm();
                    this.showKeyModal();
                } else {
                    this.appStore.toastError(res.msg);
                }
            });
        },

        /**
         * Clear Form inputs
         * @returns {void}
         */
        clearForm() {
            this.key = {
                name: "",
                expires: this.minDate,
                active: 1,
            };
            this.noExpire = false;
        },

        /**
         * Replace the form modal only after its backdrop has been removed.
         * @returns {void}
         */
        async showKeyModal() {
            await this.hideModal(this.keyaddmodal, this.$refs.keyaddmodal);
            this.keymodal?.show();
        },

        /**
         * Hide the generated key modal through its Bootstrap instance.
         * @returns {void}
         */
        hideKeyModal() {
            this.hideModal(this.keymodal, this.$refs.keymodal);
        },

        /**
         * Hide a modal after an in-progress show transition has completed.
         * @param {import("bootstrap").Modal|null} modal Bootstrap modal instance
         * @param {HTMLElement} element Modal element
         * @returns {Promise<void>}
         */
        hideModal(modal, element) {
            if (!modal) {
                return Promise.resolve();
            }

            return new Promise((resolve) => {
                const hide = () => {
                    element.removeEventListener("shown.bs.modal", hide);
                    modal.hide();
                };

                if (element.classList.contains("show")) {
                    element.addEventListener("hidden.bs.modal", resolve, { once: true });
                } else if (!this[`${element === this.$refs.keyaddmodal ? "keyaddmodal" : "keymodal"}Showing`]) {
                    resolve();
                    return;
                } else {
                    element.addEventListener("hidden.bs.modal", resolve, { once: true });
                }

                if (this[`${element === this.$refs.keyaddmodal ? "keyaddmodal" : "keymodal"}Showing`]) {
                    element.addEventListener("shown.bs.modal", hide, { once: true });
                } else {
                    hide();
                }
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

.shadow-box {
    padding: 20px;
}

textarea {
    min-height: 150px;
}

.dark-calendar::-webkit-calendar-picker-indicator {
    filter: invert(1);
}

.weekday-picker {
    display: flex;
    gap: 10px;

    & > div {
        display: flex;
        flex-direction: column;
        align-items: center;
        width: 40px;

        .form-check-inline {
            margin-right: 0;
        }
    }
}

.day-picker {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;

    & > div {
        display: flex;
        flex-direction: column;
        align-items: center;
        width: 40px;

        .form-check-inline {
            margin-right: 0;
        }
    }
}
</style>
