<template>
    <div class="input-group mb-3">
        <select :id="id" ref="select" v-model="model" class="form-select" :disabled="disabled" :required="required">
            <option v-for="option in options" :key="option" :value="option.value" :disabled="option.disabled">
                {{ option.label }}
            </option>
        </select>
        <button
            type="button"
            class="btn btn-outline-primary"
            :class="{ disabled: actionDisabled }"
            :aria-label="actionAriaLabel"
            @click="action()"
        >
            <app-icon :icon="icon" aria-hidden="true" />
        </button>
    </div>
</template>

<script>
/**
 * Generic select field with a customizable action on the right.
 * Action is passed in as a function.
 */
export default {
    props: {
        options: {
            type: Array,
            default: () => [],
        },
        /**
         * The id of the form which will be targeted by a <label for=..
         */
        id: {
            type: String,
            required: true,
        },
        /**
         * The value of the select field.
         */
        modelValue: {
            type: Number,
            default: null,
        },
        /**
         * Whether the select field is enabled / disabled.
         */
        disabled: {
            type: Boolean,
            default: false,
        },
        /**
         * The icon displayed in the right button of the select field.
         * Accepts an app icon string identifier.
         * @example "plus"
         */
        icon: {
            type: String,
            required: true,
        },
        /**
         * The action to be performed when the button is clicked.
         * Action is passed in as a function.
         */
        action: {
            type: Function,
            default: () => {},
        },
        /**
         * The aria-label of the action button
         */
        actionAriaLabel: {
            type: String,
            required: true,
        },
        /**
         * Whether the action button is disabled.
         * @example true
         */
        actionDisabled: {
            type: Boolean,
            default: false,
        },
        /**
         * Whether the select field is required.
         * @example true
         */
        required: {
            type: Boolean,
            default: false,
        },
        /**
         * Why the form cannot be saved with this field. The browser shows it at the field and focuses that.
         */
        error: {
            type: String,
            default: "",
        },
    },
    emits: ["update:modelValue"],
    computed: {
        /**
         * Send value update to parent on change.
         */
        model: {
            get() {
                return this.modelValue;
            },
            set(value) {
                this.$emit("update:modelValue", value);
            },
        },
    },
    watch: {
        error: "showError",
    },
    /**
     * @this {{ showError: () => void }}
     * @returns {void}
     */
    mounted() {
        this.showError();
    },
    methods: {
        /**
         * @this {{ $refs: { select: HTMLSelectElement }, error: string }}
         * @returns {void}
         */
        showError() {
            this.$refs.select.setCustomValidity(this.error);
        },
    },
};
</script>
