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
                            {{ $t("Setup Docker Host") }}
                        </h5>
                        <button type="button" class="btn-close" data-bs-dismiss="modal" :aria-label="$t('Close')" />
                    </div>
                    <div class="modal-body">
                        <div class="mb-3">
                            <label for="docker-name" class="form-label">{{ $t("Friendly Name") }}</label>
                            <input
                                id="docker-name"
                                v-model="dockerHost.name"
                                type="text"
                                class="form-control"
                                required
                            />
                        </div>

                        <div class="mb-3">
                            <label for="docker-type" class="form-label">{{ $t("Connection Type") }}</label>
                            <select id="docker-type" v-model="dockerHost.dockerType" class="form-select">
                                <option v-for="type in connectionTypes" :key="type" :value="type">
                                    {{ $t(type) }}
                                </option>
                            </select>
                        </div>

                        <div class="mb-3">
                            <label for="docker-daemon" class="form-label">{{ $t("Docker Daemon") }}</label>
                            <input
                                id="docker-daemon"
                                v-model="dockerHost.dockerDaemon"
                                type="text"
                                class="form-control"
                                required
                            />

                            <i18n-t tag="div" keypath="Examples:" class="form-text">
                                <ul>
                                    <li><code>/var/run/docker.sock</code></li>
                                    <li><code>http://localhost:2375</code></li>
                                    <li><code>https://localhost:2376 (TLS)</code></li>
                                </ul>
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
        {{ $t("deleteDockerHostMsg") }}
    </Confirm>
</template>

<script lang="ts">
import type { Reply } from "@/composables/requests";
import { request } from "@/composables/requests";
import { createModalPreservingFocus } from "@/util/modal-focus";
import Confirm from "@/components/Confirm.vue";

export default {
    components: {
        Confirm,
    },
    props: {},
    emits: ["added", "deleted"],
    data() {
        return {
            modal: null,
            processing: false,
            /** Changes when the dialog opens or closes, so that a late reply leaves alone what the user did after it. */
            opening: 0,
            id: null,
            connectionTypes: ["socket", "tcp"],
            dockerHost: {
                name: "",
                dockerDaemon: "",
                dockerType: "",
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
        unlock(opening: number) {
            const isCurrent = opening === this.opening;
            if (isCurrent) {
                this.processing = false;
            }
            return isCurrent;
        },

        /**
         * Unlocks the form after a reply, and closes it if the request succeeded.
         * @param {number} opening The opening that sent the request
         * @param {Reply} res Reply to the request
         * @returns {void}
         */
        finish(opening: number, res: Reply) {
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
         * @param {number} dockerHostID ID of host to show
         * @returns {void}
         */
        show(dockerHostID) {
            this.opening++;
            this.processing = false;
            if (dockerHostID) {
                let found = false;

                this.id = dockerHostID;

                for (let n of this.appStore.dockerHostList) {
                    if (n.id === dockerHostID) {
                        this.dockerHost = n;
                        found = true;
                        break;
                    }
                }

                if (!found) {
                    this.appStore.toastError("Docker Host not found!");
                }
            } else {
                this.id = null;
                this.dockerHost = {
                    name: "",
                    dockerType: "socket",
                    dockerDaemon: "/var/run/docker.sock",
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
            request("addDockerHost", [this.dockerHost, id], id ? "repeat" : "add").then((res) => {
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
            request("testDockerHost", [this.dockerHost], "repeat").then((res) => {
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
            request("deleteDockerHost", [id], "repeat").then((res) => {
                this.appStore.toastRes(res);
                this.finish(opening, res);

                if (res.ok) {
                    this.$emit("deleted", id);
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
</style>
