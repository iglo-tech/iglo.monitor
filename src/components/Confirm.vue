<template>
    <div ref="modal" class="modal fade" tabindex="-1">
        <div class="modal-dialog">
            <div class="modal-content">
                <div class="modal-header">
                    <h5 id="exampleModalLabel" class="modal-title">
                        {{ title || $t("Confirm") }}
                    </h5>
                    <button type="button" class="btn-close" data-bs-dismiss="modal" :aria-label="$t('Close')" />
                </div>
                <div class="modal-body">
                    <slot />
                </div>
                <div class="modal-footer">
                    <button type="button" class="btn" :class="btnStyle" @click="yes">
                        {{ yesText || $t("Yes") }}
                    </button>
                    <button type="button" class="btn btn-secondary" @click="no">
                        {{ noText || $t("No") }}
                    </button>
                </div>
            </div>
        </div>
    </div>
</template>

<script>
import { createModalPreservingFocus } from "@/util/modal-focus";

export default {
    props: {
        /** Style of button */
        btnStyle: {
            type: String,
            default: "btn-primary",
        },
        /** Text to use as yes */
        yesText: {
            type: String,
            default: null,
        },
        /** Text to use as no */
        noText: {
            type: String,
            default: null,
        },
        /** Title to show on modal. Defaults to translated version of "Config" */
        title: {
            type: String,
            default: null,
        },
    },
    emits: ["yes", "no"],
    data: () => ({
        modal: /** @type {ReturnType<typeof createModalPreservingFocus> | null} */ (null),
    }),
    mounted() {
        this.modal = createModalPreservingFocus(this.$refs.modal);
    },
    methods: {
        /**
         * Show the confirm dialog
         * @returns {void}
         */
        show() {
            this.modal.show();
        },
        /**
         * Close the dialog without an answer
         * @returns {void}
         */
        hide() {
            this.modal?.hide();
        },
        /**
         * @fires string "yes" Notify the parent when Yes is pressed
         * @returns {void}
         */
        yes() {
            this.answer("yes");
        },
        /**
         * @fires string "no" Notify the parent when No is pressed
         * @returns {void}
         */
        no() {
            this.answer("no");
        },
        /**
         * The first answer counts, and at once: the page may change before the dialog has faded out.
         * @param {"yes"|"no"} eventName Event to emit
         * @returns {void}
         */
        answer(eventName) {
            if (!this.modal.isWanted) {
                return;
            }
            this.modal.hide();
            this.$emit(eventName);
        },
    },
};
</script>
