<template>
    <div class="mb-3">
        <label for="aliyun-sms-access-key-id" class="form-label">
            {{ $t("AccessKeyId") }}
            <span style="color: red"><sup>*</sup></span>
        </label>
        <HiddenInput
            id="aliyun-sms-access-key-id"
            v-model="$parent.notification.accessKeyId"
            :required="true"
            autocomplete="new-password"
        ></HiddenInput>

        <label for="aliyun-sms-secret-access-key" class="form-label">
            {{ $t("SecretAccessKey") }}
            <span style="color: red"><sup>*</sup></span>
        </label>
        <HiddenInput
            id="aliyun-sms-secret-access-key"
            v-model="$parent.notification.secretAccessKey"
            :required="true"
            autocomplete="new-password"
        ></HiddenInput>

        <label for="aliyun-sms-phonenumber" class="form-label">
            {{ $t("PhoneNumbers") }}
            <span style="color: red"><sup>*</sup></span>
        </label>
        <HiddenInput
            id="aliyun-sms-phonenumber"
            v-model="$parent.notification.phonenumber"
            :required="true"
            autocomplete="new-password"
        ></HiddenInput>

        <label for="aliyun-sms-template-code" class="form-label">
            {{ $t("TemplateCode") }}
            <span style="color: red"><sup>*</sup></span>
        </label>
        <input
            id="aliyun-sms-template-code"
            v-model="$parent.notification.templateCode"
            type="text"
            class="form-control"
            required
        />

        <label for="aliyun-sms-sign-name" class="form-label">
            {{ $t("SignName") }}
            <span style="color: red"><sup>*</sup></span>
        </label>
        <input
            id="aliyun-sms-sign-name"
            v-model="$parent.notification.signName"
            type="text"
            class="form-control"
            required
        />
        <div class="form-check form-switch">
            <label for="aliyun-sms-optional-parameters" class="form-check-label">{{ $t("OptionalParameters") }}</label>
            <input
                id="aliyun-sms-optional-parameters"
                v-model="$parent.notification.optionalParameters"
                class="form-check-input"
                type="checkbox"
            />
            <div class="form-text">{{ $t("aliyun_enable_optional_variables_at_the_risk_of_non_delivery") }}</div>
        </div>
        <br />
        <div class="form-text">
            <i18n-t tag="p" keypath="aliyun-template-requirements-and-parameters">
                <template #parameters>
                    <code>${name} ${time} ${status}</code>
                </template>
            </i18n-t>
            <i18n-t tag="p" keypath="aliyun-template-optional-parameters">
                <template #parameters>
                    <code>${msg}</code>
                </template>
            </i18n-t>
            <i18n-t tag="p" keypath="Read more:">
                <a href="https://help.aliyun.com/document_detail/101414.html" target="_blank">
                    https://help.aliyun.com/document_detail/101414.html
                </a>
            </i18n-t>
        </div>
    </div>
</template>
<script>
import HiddenInput from "@/components/HiddenInput.vue";

export default {
    components: {
        HiddenInput,
    },
};
</script>
