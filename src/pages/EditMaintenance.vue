<template>
    <transition name="slide-fade" appear>
        <div>
            <NotFoundState
                v-if="loadError"
                :title="pageName"
                :message="loadError"
                back-to="/maintenance"
                :back-label="$t('Maintenance')"
            />
            <LockedWhileLoading v-else :title="pageName" :loading="isLoading">
                <form @submit.prevent="submit">
                    <div class="shadow-box shadow-box-with-fixed-bottom-bar">
                        <div
                            v-for="part in unreadableSchedule"
                            :key="part.label"
                            class="alert alert-danger rounded-3"
                            role="alert"
                        >
                            <p :class="{ 'mb-0': !part.remove }">{{ part.message }}</p>
                            <button v-if="part.remove" type="button" class="btn btn-normal" @click="part.remove()">
                                {{ $t("removeDate", [$t(part.label)]) }}
                            </button>
                        </div>
                        <div class="row">
                            <div class="col-xl-10">
                                <!-- Title -->
                                <div class="mb-3">
                                    <label for="name" class="form-label">{{ $t("Title") }}</label>
                                    <input
                                        id="name"
                                        v-model="maintenance.title"
                                        type="text"
                                        class="form-control"
                                        required
                                    />
                                </div>

                                <!-- Description -->
                                <div class="my-3">
                                    <label for="description" class="form-label">{{ $t("Description") }}</label>
                                    <textarea
                                        id="description"
                                        v-model="maintenance.description"
                                        class="form-control"
                                    ></textarea>
                                    <div class="form-text">
                                        {{ $t("markdownSupported") }}
                                    </div>
                                </div>

                                <!-- Affected Monitors -->
                                <h2 class="mt-5">{{ $t("Affected Monitors") }}</h2>

                                <div class="my-3">
                                    <div class="d-flex justify-content-between align-items-center mb-2">
                                        <div class="form-text">{{ $t("affectedMonitorsDescription") }}</div>
                                    </div>

                                    <VueMultiselect
                                        id="affected_monitors"
                                        v-model="affectedMonitors"
                                        :options="affectedMonitorsOptionsWithSelectAll"
                                        track-by="id"
                                        label="pathName"
                                        :multiple="true"
                                        :close-on-select="false"
                                        :clear-on-select="false"
                                        :preserve-search="true"
                                        :placeholder="$t('Pick Affected Monitors...')"
                                        :preselect-first="false"
                                        :max-height="600"
                                        :taggable="false"
                                        @select="onMonitorSelect"
                                        @remove="onMonitorRemove"
                                    >
                                        <template #option="props">
                                            <span v-if="props.option.id === 'select-all'">
                                                {{
                                                    affectedMonitorsAllSelected ? $t("Deselect All") : $t("Select All")
                                                }}
                                            </span>
                                            <span v-else>{{ props.option.pathName }}</span>
                                        </template>
                                    </VueMultiselect>
                                </div>

                                <h2 class="mt-5">{{ $t("Date and Time") }}</h2>

                                <!-- Strategy -->
                                <div class="my-3">
                                    <label for="strategy" class="form-label">{{ $t("Strategy") }}</label>
                                    <select id="strategy" v-model="maintenance.strategy" class="form-select">
                                        <option value="manual">{{ $t("strategyManual") }}</option>
                                        <option value="single">{{ $t("Single Maintenance Window") }}</option>
                                        <option value="cron">{{ $t("cronExpression") }}</option>
                                        <option value="recurring-interval">
                                            {{ $t("Recurring") }} - {{ $t("recurringInterval") }}
                                        </option>
                                        <option value="recurring-weekday">
                                            {{ $t("Recurring") }} - {{ $t("dayOfWeek") }}
                                        </option>
                                        <option value="recurring-day-of-month">
                                            {{ $t("Recurring") }} - {{ $t("dayOfMonth") }}
                                        </option>
                                    </select>
                                </div>

                                <template v-if="maintenance.strategy === 'cron'">
                                    <!-- Cron -->
                                    <div class="my-3">
                                        <label for="cron" class="form-label">
                                            {{ $t("cronExpression") }}
                                        </label>
                                        <p>{{ $t("cronScheduleDescription", { description: cronDescription }) }}</p>
                                        <input
                                            id="cron"
                                            v-model="maintenance.cron"
                                            type="text"
                                            class="form-control"
                                            required
                                        />
                                    </div>

                                    <div class="my-3">
                                        <!-- Duration -->
                                        <label for="duration" class="form-label">
                                            {{ $t("Duration (Minutes)") }}
                                        </label>
                                        <input
                                            id="duration"
                                            v-model="maintenance.durationMinutes"
                                            type="number"
                                            class="form-control"
                                            required
                                            min="1"
                                            step="1"
                                        />
                                    </div>
                                </template>

                                <!-- Recurring - Interval -->
                                <template v-if="maintenance.strategy === 'recurring-interval'">
                                    <div class="my-3">
                                        <label for="interval-day" class="form-label">
                                            {{ $t("recurringInterval") }}

                                            <template v-if="maintenance.intervalDay >= 1">
                                                ({{
                                                    $t("recurringIntervalMessage", maintenance.intervalDay, [
                                                        maintenance.intervalDay,
                                                    ])
                                                }})
                                            </template>
                                        </label>
                                        <input
                                            id="interval-day"
                                            v-model="maintenance.intervalDay"
                                            type="number"
                                            class="form-control"
                                            required
                                            min="1"
                                            max="3650"
                                            step="1"
                                        />
                                    </div>
                                </template>

                                <!-- Recurring - Weekday -->
                                <template v-if="maintenance.strategy === 'recurring-weekday'">
                                    <div class="my-3">
                                        <label for="interval-day" class="form-label">
                                            {{ $t("dayOfWeek") }}
                                        </label>

                                        <!-- Weekday Picker -->
                                        <div class="weekday-picker">
                                            <div v-for="(weekday, index) in weekdays" :key="index">
                                                <label class="form-check-label" :for="weekday.id">
                                                    {{ $t(weekday.langKey) }}
                                                </label>
                                                <div class="form-check-inline">
                                                    <input
                                                        :id="weekday.id"
                                                        v-model="maintenance.weekdays"
                                                        type="checkbox"
                                                        :value="weekday.value"
                                                        class="form-check-input"
                                                    />
                                                </div>
                                            </div>
                                        </div>
                                    </div>
                                </template>

                                <!-- Recurring - Day of month -->
                                <template v-if="maintenance.strategy === 'recurring-day-of-month'">
                                    <div class="my-3">
                                        <label for="interval-day" class="form-label">
                                            {{ $t("dayOfMonth") }}
                                        </label>

                                        <!-- Day Picker -->
                                        <div class="day-picker">
                                            <div v-for="index in 31" :key="index">
                                                <label class="form-check-label" :for="'day' + index">{{ index }}</label>
                                                <div class="form-check-inline">
                                                    <input
                                                        :id="'day' + index"
                                                        v-model="maintenance.daysOfMonth"
                                                        type="checkbox"
                                                        :value="index"
                                                        class="form-check-input"
                                                    />
                                                </div>
                                            </div>
                                        </div>

                                        <div class="mt-3 mb-2">{{ $t("lastDay") }}</div>

                                        <div v-for="(lastDay, index) in lastDays" :key="index" class="form-check">
                                            <input
                                                :id="lastDay.langKey"
                                                v-model="maintenance.daysOfMonth"
                                                type="checkbox"
                                                :value="lastDay.value"
                                                class="form-check-input"
                                            />
                                            <label class="form-check-label" :for="lastDay.langKey">
                                                {{ $t(lastDay.langKey) }}
                                            </label>
                                        </div>
                                    </div>
                                </template>

                                <template
                                    v-if="
                                        maintenance.strategy === 'recurring-interval' ||
                                        maintenance.strategy === 'recurring-weekday' ||
                                        maintenance.strategy === 'recurring-day-of-month'
                                    "
                                >
                                    <!-- Maintenance Time Window of a Day -->
                                    <div class="my-3">
                                        <label class="form-label">{{ $t("Maintenance Time Window of a Day") }}</label>
                                        <Datepicker
                                            v-model="maintenance.timeRange"
                                            :dark="isDark"
                                            timePicker
                                            disableTimeRangeValidation
                                            range
                                        />
                                    </div>
                                </template>

                                <template
                                    v-if="
                                        maintenance.strategy === 'recurring-interval' ||
                                        maintenance.strategy === 'recurring-weekday' ||
                                        maintenance.strategy === 'recurring-day-of-month' ||
                                        maintenance.strategy === 'cron' ||
                                        maintenance.strategy === 'single'
                                    "
                                >
                                    <!-- Timezone -->
                                    <div class="mb-4">
                                        <label for="timezone" class="form-label">
                                            {{ $t("Timezone") }}
                                        </label>
                                        <select id="timezone" v-model="maintenance.timezoneOption" class="form-select">
                                            <option value="SAME_AS_SERVER">{{ $t("sameAsServerTimezone") }}</option>
                                            <option value="UTC">UTC</option>
                                            <option
                                                v-for="(timezone, index) in timezoneList"
                                                :key="index"
                                                :value="timezone.value"
                                            >
                                                {{ timezone.name }}
                                            </option>
                                        </select>
                                    </div>

                                    <!-- Date Range -->
                                    <div class="my-3">
                                        <label v-if="maintenance.strategy !== 'single'" class="form-label">
                                            {{ $t("Effective Date Range") }}
                                        </label>

                                        <div class="row">
                                            <div class="col">
                                                <div class="mb-2">{{ $t("startDateTime") }}</div>
                                                <input
                                                    v-model="maintenance.dateRange[0]"
                                                    type="datetime-local"
                                                    max="9999-12-31T23:59"
                                                    class="form-control"
                                                    :required="maintenance.strategy === 'single'"
                                                />
                                            </div>

                                            <div class="col">
                                                <div class="mb-2">{{ $t("endDateTime") }}</div>
                                                <input
                                                    v-model="maintenance.dateRange[1]"
                                                    type="datetime-local"
                                                    max="9999-12-31T23:59"
                                                    class="form-control"
                                                    :required="maintenance.strategy === 'single'"
                                                />
                                            </div>
                                        </div>
                                    </div>
                                </template>

                                <template v-if="maintenance.strategy === 'single'">
                                    <div class="my-3">
                                        <div class="d-flex gap-2 flex-wrap">
                                            <button
                                                type="button"
                                                class="btn btn-sm"
                                                :class="
                                                    currentDurationMinutes === 15
                                                        ? 'btn-primary'
                                                        : 'btn-outline-primary'
                                                "
                                                :disabled="currentDurationMinutes === 15"
                                                @click="setQuickDuration(15)"
                                            >
                                                {{ $t("minuteShort", 15) }}
                                            </button>
                                            <button
                                                type="button"
                                                class="btn btn-sm"
                                                :class="
                                                    currentDurationMinutes === 30
                                                        ? 'btn-primary'
                                                        : 'btn-outline-primary'
                                                "
                                                :disabled="currentDurationMinutes === 30"
                                                @click="setQuickDuration(30)"
                                            >
                                                {{ $t("minuteShort", 30) }}
                                            </button>
                                            <button
                                                type="button"
                                                class="btn btn-sm"
                                                :class="
                                                    currentDurationMinutes === 60
                                                        ? 'btn-primary'
                                                        : 'btn-outline-primary'
                                                "
                                                :disabled="currentDurationMinutes === 60"
                                                @click="setQuickDuration(60)"
                                            >
                                                {{ $t("hours", 1) }}
                                            </button>
                                            <button
                                                type="button"
                                                class="btn btn-sm"
                                                :class="
                                                    currentDurationMinutes === 120
                                                        ? 'btn-primary'
                                                        : 'btn-outline-primary'
                                                "
                                                :disabled="currentDurationMinutes === 120"
                                                @click="setQuickDuration(120)"
                                            >
                                                {{ $t("hours", 2) }}
                                            </button>
                                            <button
                                                type="button"
                                                class="btn btn-sm"
                                                :class="
                                                    currentDurationMinutes === 240
                                                        ? 'btn-primary'
                                                        : 'btn-outline-primary'
                                                "
                                                :disabled="currentDurationMinutes === 240"
                                                @click="setQuickDuration(240)"
                                            >
                                                {{ $t("hours", 4) }}
                                            </button>
                                            <button
                                                type="button"
                                                class="btn btn-sm"
                                                :class="
                                                    currentDurationMinutes === 480
                                                        ? 'btn-primary'
                                                        : 'btn-outline-primary'
                                                "
                                                :disabled="currentDurationMinutes === 480"
                                                @click="setQuickDuration(480)"
                                            >
                                                {{ $t("hours", 8) }}
                                            </button>
                                            <button
                                                type="button"
                                                class="btn btn-sm"
                                                :class="
                                                    currentDurationMinutes === 720
                                                        ? 'btn-primary'
                                                        : 'btn-outline-primary'
                                                "
                                                :disabled="currentDurationMinutes === 720"
                                                @click="setQuickDuration(720)"
                                            >
                                                {{ $t("hours", 12) }}
                                            </button>
                                            <button
                                                type="button"
                                                class="btn btn-sm"
                                                :class="
                                                    currentDurationMinutes === 1440
                                                        ? 'btn-primary'
                                                        : 'btn-outline-primary'
                                                "
                                                :disabled="currentDurationMinutes === 1440"
                                                @click="setQuickDuration(1440)"
                                            >
                                                {{ $t("hours", 24) }}
                                            </button>
                                        </div>
                                        <div class="form-text">{{ $t("Sets end time based on start time") }}</div>
                                    </div>
                                </template>
                            </div>
                        </div>

                        <div class="fixed-bottom-bar p-3">
                            <button
                                id="monitor-submit-btn"
                                class="btn btn-primary"
                                type="submit"
                                :disabled="processing"
                            >
                                {{ $t("Save") }}
                            </button>
                        </div>
                    </div>
                </form>
            </LockedWhileLoading>
        </div>
    </transition>
</template>

<script>
import { request } from "@/composables/requests";
import LockedWhileLoading from "@/components/LockedWhileLoading.vue";
import NotFoundState from "@/components/NotFoundState.vue";
import VueMultiselect from "vue-multiselect";
import Datepicker from "@vuepic/vue-datepicker";
import { timezoneList } from "@/util-frontend";
import cronstrue from "cronstrue/i18n";
import { findUnreadableSchedule } from "@/util/unreadable-settings";
import { useLang } from "@/composables/useLang";
import { useTheme } from "@/composables/useTheme";

export default {
    components: {
        LockedWhileLoading,
        NotFoundState,
        VueMultiselect,
        Datepicker,
    },

    setup() {
        const { isDark } = useTheme();
        const { language } = useLang();
        return { isDark, language };
    },

    data() {
        return {
            timezoneList: timezoneList(),
            processing: false,
            /** Why the saved maintenance could not be loaded. There is nothing to edit then. */
            loadError: null,
            /** Whether the page has all that it asks for. What it asked for is lost with the connection. */
            loaded: false,
            requestGeneration: 0,
            maintenance: {},
            affectedMonitors: [],
            affectedMonitorsOptions: /** @type {{ id: number, pathName: string }[]} */ ([]),
            hasUnreadableTimes: false,
            neverEnd: false,
            lastDays: [
                {
                    langKey: "lastDay1",
                    value: "lastDay1",
                },
            ],
            weekdays: [
                {
                    id: "weekday1",
                    langKey: "weekdayShortMon",
                    value: 1,
                },
                {
                    id: "weekday2",
                    langKey: "weekdayShortTue",
                    value: 2,
                },
                {
                    id: "weekday3",
                    langKey: "weekdayShortWed",
                    value: 3,
                },
                {
                    id: "weekday4",
                    langKey: "weekdayShortThu",
                    value: 4,
                },
                {
                    id: "weekday5",
                    langKey: "weekdayShortFri",
                    value: 5,
                },
                {
                    id: "weekday6",
                    langKey: "weekdayShortSat",
                    value: 6,
                },
                {
                    id: "weekday0",
                    langKey: "weekdayShortSun",
                    value: 0,
                },
            ],
        };
    },

    computed: {
        /**
         * Stored values that the fields cannot show. They look empty there, but an empty date has another meaning.
         * @returns {{label: string, message: string, remove: (() => void)|null}[]} One entry for each such value
         */
        unreadableSchedule() {
            return findUnreadableSchedule(this.maintenance, this.hasUnreadableTimes, (key, values) =>
                this.$t(key, values)
            );
        },

        cronDescription() {
            if (!this.maintenance.cron) {
                return "";
            }

            let locale = "";

            if (this.language) {
                locale = this.language.replace("-", "_");
            }

            // Special handling
            // If locale is also not working in your language, you can map it here
            // https://github.com/bradymholt/cRonstrue/tree/master/src/i18n/locales
            if (locale === "zh_HK") {
                locale = "zh_TW";
            }

            try {
                return cronstrue.toString(this.maintenance.cron, {
                    locale,
                });
            } catch (e) {
                return this.$t("invalidCronExpression", e.message);
            }
        },

        affectedMonitorsOptionsWithSelectAll() {
            return [
                {
                    id: "select-all",
                    pathName: this.affectedMonitorsAllSelected ? this.$t("Deselect All") : this.$t("Select All"),
                },
                ...this.affectedMonitorsOptions,
            ];
        },

        affectedMonitorsAllSelected() {
            return (
                this.affectedMonitors.length > 0 && this.affectedMonitors.length === this.affectedMonitorsOptions.length
            );
        },

        pageName() {
            let name = "Schedule Maintenance";

            if (this.isEdit) {
                name = "Edit Maintenance";
            } else if (this.isClone) {
                name = "Clone Maintenance";
            }
            return this.$t(name);
        },

        isAdd() {
            return this.$route.path === "/add-maintenance";
        },

        isEdit() {
            return this.$route.path.startsWith("/maintenance/edit");
        },

        isClone() {
            return this.$route.path.startsWith("/maintenance/clone");
        },

        /** Whether Edit or Clone still waits for the saved maintenance or its monitors. */
        isLoading() {
            return (this.isEdit || this.isClone) && !this.loaded;
        },

        /**
         * Check if maintenance has monitors
         * @returns {boolean} True if maintenance has monitors
         */
        hasMonitors() {
            return this.affectedMonitors.length > 0;
        },

        /**
         * Calculate the current duration in minutes between start and end dates
         * @returns {number|null} Duration in minutes, or null if dates are invalid
         */
        currentDurationMinutes() {
            if (!this.maintenance.dateRange?.[0] || !this.maintenance.dateRange?.[1]) {
                return null;
            }
            const start = new Date(this.maintenance.dateRange[0]);
            const end = new Date(this.maintenance.dateRange[1]);
            if (isNaN(start.getTime()) || isNaN(end.getTime())) {
                return null;
            }
            return Math.round((end.getTime() - start.getTime()) / 60000);
        },
    },
    watch: {
        // The list follows a login, also the one after a lost connection.
        "appStore.monitorListReceived"(/** @type {boolean} */ received) {
            if (received && !this.loaded) {
                this.load();
            }
        },
        "$route.fullPath"() {
            this.start();
        },

        neverEnd(value) {
            if (value) {
                this.maintenance.recurringEndDate = "";
            }
        },
    },
    mounted() {
        this.start();
    },
    beforeUnmount() {
        this.requestGeneration++;
    },
    methods: {
        /**
         * Show the page of the route. A new maintenance needs nothing from the server, so it is filled in once, at
         * once, and a later load keeps what was typed.
         * @returns {void}
         */
        start() {
            this.loaded = false;
            if (this.isAdd) {
                this.init();
            }
            this.load();
        },

        /**
         * Load the choices and then the maintenance, once the login has brought the monitor list. An earlier request
         * would be refused, and the maintenance would lack the monitors that have no choice yet.
         * @returns {void}
         */
        load() {
            if (!this.appStore.monitorListReceived) {
                return;
            }
            const generation = ++this.requestGeneration;
            this.appStore.getMonitorList((res) => {
                if (generation !== this.requestGeneration) {
                    return;
                }
                if (res.ok) {
                    this.affectedMonitorsOptions = Object.values(this.appStore.monitorList)
                        .sort((m1, m2) => {
                            if (m1.active !== m2.active) {
                                if (m1.active === 0) {
                                    return 1;
                                }

                                if (m2.active === 0) {
                                    return -1;
                                }
                            }

                            if (m1.weight !== m2.weight) {
                                if (m1.weight > m2.weight) {
                                    return -1;
                                }

                                if (m1.weight < m2.weight) {
                                    return 1;
                                }
                            }

                            return m1.pathName.localeCompare(m2.pathName);
                        })
                        .map((monitor) => ({ id: monitor.id, pathName: monitor.pathName }));
                }
                if (this.isAdd) {
                    this.loaded = true;
                } else {
                    this.init();
                }
            });
        },

        /**
         * Initialise page
         * @returns {void}
         */
        init() {
            const generation = ++this.requestGeneration;
            this.processing = false;
            this.affectedMonitors = [];
            this.hasUnreadableTimes = false;

            this.loadError = null;
            if (this.isAdd) {
                // Get current date/time in local timezone
                const now = new Date();
                const oneHourLater = new Date(now.getTime() + 60 * 60000);

                const formatDateTime = (date) => {
                    const year = date.getFullYear();
                    const month = String(date.getMonth() + 1).padStart(2, "0");
                    const day = String(date.getDate()).padStart(2, "0");
                    const hours = String(date.getHours()).padStart(2, "0");
                    const minutes = String(date.getMinutes()).padStart(2, "0");
                    return `${year}-${month}-${day}T${hours}:${minutes}`;
                };

                this.maintenance = {
                    title: "",
                    description: "",
                    strategy: "single",
                    active: 1,
                    cron: "30 3 * * *",
                    durationMinutes: 60,
                    intervalDay: 1,
                    dateRange: [formatDateTime(now), formatDateTime(oneHourLater)],
                    timeRange: [
                        {
                            hours: 2,
                            minutes: 0,
                        },
                        {
                            hours: 3,
                            minutes: 0,
                        },
                    ],
                    weekdays: [],
                    daysOfMonth: [],
                    timezoneOption: "SAME_AS_SERVER",
                };
            } else if (this.isEdit || this.isClone) {
                const maintenanceID = this.$route.params.id;
                this.appStore.getSocket().emit("getMaintenance", maintenanceID, (res) => {
                    if (this.requestGeneration !== generation || this.$route.params.id !== maintenanceID) {
                        return;
                    }
                    if (res.ok) {
                        this.hasUnreadableTimes = res.maintenance.timeRange.includes(null);
                        if (this.hasUnreadableTimes) {
                            // The picker cannot show one time alone, so it stays empty.
                            res.maintenance.timeRange = null;
                        }
                        this.maintenance = res.maintenance;

                        if (this.isClone) {
                            this.maintenance.id = undefined; // Remove id when cloning as we want a new id
                            this.maintenance.title = this.$t("cloneOf", [this.maintenance.title]);
                        }

                        this.appStore.getSocket().emit("getMonitorMaintenance", maintenanceID, (res) => {
                            if (this.requestGeneration !== generation || this.$route.params.id !== maintenanceID) {
                                return;
                            }
                            this.loaded = true;
                            if (res.ok) {
                                Object.values(res.monitors).forEach((monitor) => {
                                    this.affectedMonitors.push(
                                        this.affectedMonitorsOptions.find((item) => item.id === monitor.id)
                                    );
                                });
                            } else {
                                // Without its monitors, a save would replace them.
                                this.loadError = res.msg;
                            }
                        });
                    } else {
                        this.loaded = true;
                        this.loadError = res.msgi18n ? this.$t(res.msg) : res.msg;
                    }
                });
            }
        },

        onMonitorSelect(selectedOption) {
            if (selectedOption.id === "select-all") {
                this.affectedMonitors = this.affectedMonitors.filter((m) => m.id !== "select-all");

                if (this.affectedMonitorsAllSelected) {
                    this.affectedMonitors = [];
                } else {
                    this.affectedMonitors = this.affectedMonitorsOptions.slice();
                }
            }
        },

        onMonitorRemove(removedOption) {
            if (removedOption.id === "select-all") {
                this.affectedMonitors = this.affectedMonitors.filter((m) => m.id !== "select-all");
            }
        },

        /**
         * Set quick duration for single maintenance
         * Calculates end time based on start time + duration in minutes
         * @param {number} minutes Duration in minutes
         * @returns {void}
         */
        setQuickDuration(minutes) {
            if (!this.maintenance.dateRange[0]) {
                this.appStore.toastError(this.$t("Please set start time first"));
                return;
            }

            const startDate = new Date(this.maintenance.dateRange[0]);
            const endDate = new Date(startDate.getTime() + minutes * 60000);

            const year = endDate.getFullYear();
            const month = String(endDate.getMonth() + 1).padStart(2, "0");
            const day = String(endDate.getDate()).padStart(2, "0");
            const hours = String(endDate.getHours()).padStart(2, "0");
            const mins = String(endDate.getMinutes()).padStart(2, "0");

            this.maintenance.dateRange[1] = `${year}-${month}-${day}T${hours}:${mins}`;
        },

        /**
         * Create new maintenance
         * @returns {Promise<void>}
         */
        async submit() {
            this.processing = true;
            const generation = this.requestGeneration;
            const route = this.$route.fullPath;

            const [unreadable] = this.unreadableSchedule;
            const problem = this.hasMonitors ? unreadable?.message : this.$t("Pick Affected Monitors...");
            if (problem) {
                this.appStore.toastError(problem);
                this.processing = false;
                return;
            }

            const relations = {
                monitors: this.affectedMonitors,
            };

            if (this.isAdd || this.isClone) {
                this.appStore.addMaintenance(this.maintenance, relations, (res) => {
                    if (this.requestGeneration !== generation || this.$route.fullPath !== route) {
                        return;
                    }
                    if (res.ok) {
                        this.appStore.toastRes(res);
                        this.processing = false;
                        this.appStore.getMonitorList();
                        this.appStore.getMaintenanceList();
                        this.$router.push("/maintenance");
                    } else {
                        this.appStore.toastRes(res);
                        this.processing = false;
                    }
                });
            } else {
                request("editMaintenance", [this.maintenance, relations], "repeat").then((res) => {
                    if (this.requestGeneration !== generation || this.$route.fullPath !== route) {
                        return;
                    }
                    if (res.ok) {
                        this.processing = false;
                        this.appStore.toastRes(res);
                        this.appStore.getMonitorList();
                        this.appStore.getMaintenanceList();
                        this.$router.push("/maintenance");
                    } else {
                        this.processing = false;
                        this.appStore.toastError(res.msg);
                    }
                });
            }
        },
    },
};
</script>

<style lang="scss" scoped>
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
