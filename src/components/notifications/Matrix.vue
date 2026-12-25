<template>
    <div class="mb-3">
        <label for="matrix-homeserver-url" class="form-label">{{ $t("matrixHomeserverURL") }}</label>
        <span style="color: red"><sup>*</sup></span>
        <input
            id="matrix-homeserver-url"
            v-model="$parent.notification.homeserverUrl"
            type="text"
            class="form-control"
            :required="true"
        />
    </div>
    <div class="mb-3">
        <label for="matrix-internal-room-id" class="form-label">{{ $t("Internal Room Id") }}</label>
        <span style="color: red"><sup>*</sup></span>
        <input
            id="matrix-internal-room-id"
            v-model="$parent.notification.internalRoomId"
            type="text"
            class="form-control"
            required="true"
        />
    </div>
    <div class="mb-3">
        <label for="matrix-access-token" class="form-label">{{ $t("Access Token") }}</label>
        <span style="color: red"><sup>*</sup></span>
        <HiddenInput
            id="matrix-access-token"
            v-model="$parent.notification.accessToken"
            :required="true"
            autocomplete="new-password"
            :maxlength="500"
        ></HiddenInput>
    </div>

    <div class="form-text">
        <span style="color: red"><sup>*</sup></span>
        {{ $t("Required") }}
        <p style="margin-top: 8px">
            {{ $t("matrixDesc1") }}
        </p>
        <i18n-t tag="p" keypath="matrixDesc2" style="margin-top: 8px">
            <code>
                curl -XPOST --json '{"type": "m.login.password", "identifier": {"user": "botusername", "type":
                "m.id.user"}, "password": "passwordforuser"}' "https://home.server/_matrix/client/v3/login"
            </code>
            .
        </i18n-t>
    </div>

    <div class="mb-3">
        <div class="form-check form-switch">
            <input
                id="matrix-use-template"
                v-model="$parent.notification.matrixUseTemplate"
                class="form-check-input"
                type="checkbox"
            />
            <label for="matrix-use-template" class="form-check-label">{{ $t("matrixUseTemplate") }}</label>
        </div>

        <div class="form-text">
            {{ $t("matrixUseTemplateDescription") }}
        </div>
    </div>

    <template v-if="$parent.notification.matrixUseTemplate">
        <div class="mb-3">
            <label class="form-label" for="matrix-message-template">{{ $t("Message Template") }}</label>
            <TemplatedField
                as="textarea"
                id="matrix-message-template"
                v-model="$parent.notification.matrixTemplate"
                :required="true"
                :placeholder="matrixTemplatedTextareaPlaceholder"
            ></TemplatedField>
        </div>
    </template>
</template>

<script>
import HiddenInput from "@/components/HiddenInput.vue";
import TemplatedField from "@/components/TemplatedField.vue";

export default {
    components: {
        HiddenInput,
        TemplatedField,
    },
    computed: {
        matrixTemplatedTextareaPlaceholder() {
            return this.$t("Example:", [
                `
iglo.monitor Alert{% if monitorJSON %} - {{ monitorJSON['name'] }}{% endif %}

{{ msg }}
                `,
            ]);
        },
    },
};
</script>
