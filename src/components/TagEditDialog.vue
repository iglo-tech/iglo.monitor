<template>
    <form @submit.prevent="submit">
        <div ref="modal" class="modal fade" tabindex="-1" data-bs-backdrop="static">
            <div class="modal-dialog">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title">
                            {{ $t("Edit Tag") }}
                        </h5>
                        <button type="button" class="btn-close" data-bs-dismiss="modal" :aria-label="$t('Close')" />
                    </div>
                    <div class="modal-body">
                        <div class="mb-3">
                            <label for="tag-name" class="form-label">{{ $t("Name") }}</label>
                            <input
                                id="tag-name"
                                v-model="tag.name"
                                type="text"
                                class="form-control"
                                :class="{ 'is-invalid': nameInvalid }"
                                required
                            />
                            <div class="invalid-feedback">
                                {{ $t("Tag with this name already exist.") }}
                            </div>
                        </div>

                        <div class="mb-3">
                            <label for="tag-color" class="form-label">{{ $t("color") }}</label>
                            <div class="d-flex">
                                <div class="col-8 pe-1">
                                    <vue-multiselect
                                        id="tag-color"
                                        v-model="selectedColor"
                                        :options="colorOptions"
                                        :multiple="false"
                                        :searchable="true"
                                        :placeholder="$t('color')"
                                        track-by="color"
                                        label="name"
                                        select-label=""
                                        deselect-label=""
                                    >
                                        <template #option="{ option }">
                                            <div
                                                class="mx-2 py-1 px-3 rounded d-inline-flex"
                                                style="height: 24px; color: white"
                                                :style="{ backgroundColor: option.color + ' !important' }"
                                            >
                                                <span>{{ option.name }}</span>
                                            </div>
                                        </template>
                                        <template #singleLabel="{ option }">
                                            <div
                                                class="py-1 px-3 rounded d-inline-flex"
                                                style="height: 24px; color: white"
                                                :style="{ backgroundColor: option.color + ' !important' }"
                                            >
                                                <span>{{ option.name }}</span>
                                            </div>
                                        </template>
                                    </vue-multiselect>
                                </div>
                                <div class="col-4 ps-1">
                                    <input
                                        id="tag-color-hex"
                                        :aria-label="`${$t('color')} (hex)`"
                                        v-model="tag.color"
                                        type="text"
                                        class="form-control"
                                    />
                                </div>
                            </div>
                        </div>

                        <div class="mb-3">
                            <div id="tag-monitors-heading" class="form-label">
                                {{ $t("Monitors", selectedMonitors.length) }}
                            </div>
                            <div class="tag-monitors-list" role="group" aria-labelledby="tag-monitors-heading">
                                <router-link
                                    v-for="monitor in selectedMonitors"
                                    :key="monitor.id"
                                    class="d-flex align-items-center justify-content-between text-decoration-none tag-monitors-list-row py-2 px-3"
                                    :to="monitorURL(monitor.id)"
                                    @click="modal.hide()"
                                >
                                    <span>{{ monitor.name }}</span>
                                    <button
                                        type="button"
                                        class="btn-rm-monitor btn btn-outline-danger ms-2 py-1"
                                        @click.stop.prevent="removeMonitor(monitor.id)"
                                    >
                                        <app-icon class="" icon="times" />
                                    </button>
                                </router-link>
                            </div>
                            <div v-if="allMonitorList.length > 0" class="pt-3">
                                <label for="tag-add-monitor" class="form-label">{{ $t("Add a monitor") }}:</label>
                                <VueMultiselect
                                    id="tag-add-monitor"
                                    v-model="selectedAddMonitor"
                                    :options="allMonitorList"
                                    :multiple="false"
                                    :searchable="true"
                                    :placeholder="$t('Add a monitor')"
                                    label="name"
                                    trackBy="name"
                                    class="mt-1"
                                >
                                    <template #option="{ option }">
                                        <div class="d-inline-flex">
                                            <span>
                                                {{ option.name }}
                                                <Tag
                                                    v-for="monitorTag in option.tags"
                                                    :key="monitorTag"
                                                    :item="monitorTag"
                                                    :size="'sm'"
                                                />
                                            </span>
                                        </div>
                                    </template>
                                </VueMultiselect>
                            </div>
                        </div>
                    </div>

                    <div class="modal-footer">
                        <button
                            v-if="tag && tag.id !== null"
                            type="button"
                            class="btn btn-danger"
                            :disabled="processing"
                            @click="deleteConfirm"
                        >
                            {{ $t("Delete") }}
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

    <Confirm ref="confirmDelete" btn-style="btn-danger" :yes-text="$t('Yes')" :no-text="$t('No')" @yes="deleteTag">
        {{ $t("confirmDeleteTagMsg") }}
    </Confirm>
</template>

<script>
import { createModalPreservingFocus } from "@/util/modal-focus";
import Confirm from "@/components/Confirm.vue";
import Tag from "@/components/Tag.vue";
import VueMultiselect from "vue-multiselect";
import { colorOptions } from "@/util-frontend";
import { getMonitorRelativeURL } from "@/util/monitor-url";
import { request } from "@/composables/requests";

export default {
    components: {
        VueMultiselect,
        Confirm,
        Tag,
    },
    props: {
        updated: {
            type: Function,
            default: () => {},
        },
        existingTags: {
            type: Array,
            default: () => [],
        },
    },
    data() {
        return {
            modal: null,
            processing: false,
            /** Counts how often the dialog was opened, so that a late reply leaves the entry after it alone. */
            opening: 0,
            selectedColor: {
                name: null,
                color: null,
            },
            tag: {
                id: null,
                name: "",
                color: "",
                // Do not set default value here, please scroll to show()
            },
            monitors: [],
            /** @type {number[]} */
            removingMonitor: [],
            /** @type {number[]} */
            addingMonitor: [],
            selectedAddMonitor: null,
            nameInvalid: false,
        };
    },

    computed: {
        colorOptions() {
            if (!colorOptions(this).find((option) => option.color === this.tag.color)) {
                return colorOptions(this).concat({
                    name: "custom",
                    color: this.tag.color,
                });
            } else {
                return colorOptions(this);
            }
        },
        selectedMonitors() {
            return this.monitors
                .concat(
                    Object.values(this.appStore.monitorList).filter((monitor) =>
                        this.addingMonitor.includes(monitor.id)
                    )
                )
                .filter((monitor) => !this.removingMonitor.includes(monitor.id));
        },
        allMonitorList() {
            return Object.values(this.appStore.monitorList).filter(
                (monitor) => !this.selectedMonitors.includes(monitor)
            );
        },
    },

    watch: {
        // Set color option to "Custom" when a unknown color is entered
        "tag.color"(to, from) {
            if (to !== "" && colorOptions(this).find((x) => x.color === to) == null) {
                this.selectedColor.name = this.$t("Custom");
                this.selectedColor.color = to;
            }
        },
        "tag.name"(to, from) {
            if (to != null) {
                this.validate();
            }
        },
        selectedColor(to, from) {
            if (to != null) {
                this.tag.color = to.color;
            }
        },
        /**
         * Selected a monitor and add to the list.
         * @param {object} monitor Monitor to add
         * @returns {void}
         */
        selectedAddMonitor(monitor) {
            if (monitor) {
                if (this.removingMonitor.includes(monitor.id)) {
                    this.removingMonitor = this.removingMonitor.filter((id) => id !== monitor.id);
                } else {
                    this.addingMonitor.push(monitor.id);
                }
                this.selectedAddMonitor = null;
            }
        },
    },

    mounted() {
        this.modal = createModalPreservingFocus(this.$refs.modal);
    },

    methods: {
        /**
         * Show confirmation for deleting a tag
         * @returns {void}
         */
        deleteConfirm() {
            this.$refs.confirmDelete.show();
        },

        /**
         * Reset the editTag form
         * @returns {void}
         */
        reset() {
            this.selectedColor = null;
            this.tag = {
                id: null,
                name: "",
                color: "",
            };
            this.monitors = [];
            this.removingMonitor = [];
            this.addingMonitor = [];
        },

        /**
         * Check for existing tags of the same name, set invalid input
         * @returns {boolean} True if editing tag is valid
         */
        validate() {
            this.nameInvalid = false;
            const sameName = this.existingTags.find((existingTag) => existingTag.name === this.tag.name);
            if (sameName != null && sameName.id !== this.tag.id) {
                this.nameInvalid = true;
                return false;
            }
            return true;
        },

        /**
         * Load tag information for display in the edit dialog
         * @param {object} tag tag object to edit
         * @returns {void}
         */
        show(tag) {
            this.opening++;
            this.processing = false;
            if (tag) {
                this.selectedColor = this.colorOptions.find((x) => x.color === tag.color) ?? {
                    name: this.$t("Custom"),
                    color: tag.color,
                };
                this.tag.id = tag.id;
                this.tag.name = tag.name;
                this.tag.color = tag.color;
                this.monitors = this.monitorsByTag(tag.id);
                this.removingMonitor = [];
                this.addingMonitor = [];
                this.selectedAddMonitor = null;
            }

            this.modal.show();
        },

        /**
         * Submit tag and monitorTag changes to server
         * @returns {Promise<void>}
         */
        async submit() {
            if (!this.validate()) {
                return;
            }
            const { opening } = this;
            this.processing = true;
            const isStored = await this.sendChanges(opening);
            if (isStored) {
                this.updated();
            }
            this.finish(opening, isStored);
        },

        /**
         * Unlocks the form after a reply. Does nothing if the dialog was opened again since.
         * @param {number} opening The opening that sent the request
         * @param {boolean} isStored Whether the dialog can close
         * @returns {void}
         */
        finish(opening, isStored) {
            if (opening !== this.opening) {
                return;
            }
            this.processing = false;
            if (isStored) {
                this.modal.hide();
            }
        },

        /**
         * Stops at a lost connection. Other refusals do not stop the rest.
         * @param {number} opening The opening whose changes are sent, also if the dialog shows another tag meanwhile
         * @returns {Promise<boolean>} Whether everything is stored
         */
        async sendChanges(opening) {
            const addingMonitor = [...this.addingMonitor];
            const removingMonitor = [...this.removingMonitor];
            /** @type {{ id: number | null, name: string, color: string }} */
            const tag = { ...this.tag };
            if (tag.id == null) {
                const res = await request("addTag", [tag], "add");
                if (!res.ok) {
                    this.appStore.toastRes(res);
                    return false;
                }
                tag.id = res.tag.id;
                if (opening === this.opening) {
                    this.tag.id = tag.id;
                }
                this.updated();
            }

            // After a lost connection the list can be older than an earlier try.
            if (!this.appStore.monitorListReceived && addingMonitor.length + removingMonitor.length > 0) {
                const res = await request("getMonitorList", [], "repeat");
                if (!res.ok) {
                    this.appStore.toastRes(res);
                    return false;
                }
            }

            // The current lists, because they may have changed since the dialog opened.
            const usesOf = (monitorId) =>
                (this.appStore.monitorList[monitorId]?.tags ?? []).filter((use) => use.tag_id === tag.id);
            // A monitor can have the tag already if only the reply to an earlier try was lost.
            const adding = addingMonitor.filter((id) => usesOf(id).length === 0);
            /** @type {Array<["addMonitorTag" | "deleteMonitorTag", [tagID: number | null, monitorID: number, value: string | null]]>} */
            const changes = adding.map((id) => ["addMonitorTag", [tag.id, id, ""]]);
            for (const id of removingMonitor) {
                // One request removes every copy of the tag with the same value.
                for (const value of new Set(usesOf(id).map((use) => use.value))) {
                    changes.push(["deleteMonitorTag", [tag.id, id, value]]);
                }
            }

            let isStored = true;
            for (const [event, args] of changes) {
                const res = await request(event, args, "repeat");
                if (!res.ok) {
                    this.appStore.toastError(res.msg);
                    isStored = false;
                }
                if (res.lost) {
                    return false;
                }
            }

            const res = await request("editTag", [tag], "repeat");
            this.appStore.toastRes(res);
            return res.ok && isStored;
        },

        /**
         * Delete the editing tag from server
         * @returns {Promise<void>}
         */
        async deleteTag() {
            const { opening } = this;
            this.processing = true;
            const res = await request("deleteTag", [this.tag.id], "repeat");
            this.appStore.toastRes(res);
            // Also after a refusal, because the tag may be gone.
            if (!res.lost) {
                this.updated();
            }
            this.finish(opening, res.ok);
        },

        /**
         * Remove a monitor from the monitors list locally
         * @param {number} id id of the tag to remove
         * @returns {void}
         */
        removeMonitor(id) {
            if (this.addingMonitor.includes(id)) {
                this.addingMonitor = this.addingMonitor.filter((x) => x !== id);
            } else {
                this.removingMonitor.push(id);
            }
        },

        /**
         * Get monitors which has a specific tag locally
         * @param {number} tagId id of the tag to filter
         * @returns {object[]} list of monitors which has a specific tag
         */
        monitorsByTag(tagId) {
            return Object.values(this.appStore.monitorList).filter((monitor) => {
                return monitor.tags.find((monitorTag) => monitorTag.tag_id === tagId);
            });
        },

        /**
         * Get URL of monitor
         * @param {number} id ID of monitor
         * @returns {string} Relative URL of monitor
         */
        monitorURL(id) {
            return getMonitorRelativeURL(id);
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

.btn-rm-monitor {
    padding-left: 11px;
    padding-right: 11px;
}

.tag-monitors-list {
    max-height: 40vh;
    overflow-y: scroll;
}

.tag-monitors-list .tag-monitors-list-row {
    cursor: pointer;
    border-bottom: 1px solid rgba(0, 0, 0, 0.125);

    .dark & {
        border-bottom: 1px solid $dark-border-color;
    }

    &:hover {
        background-color: $highlight-white;
    }

    .dark &:hover {
        background-color: $dark-bg2;
    }
}
</style>
