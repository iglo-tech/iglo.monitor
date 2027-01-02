<template>
    <div>
        <div v-if="maintenance.strategy === 'manual'" class="timeslot">
            {{ $t("Manual") }}
        </div>
        <div v-else-if="maintenance.timeslotList.length > 0">
            <div class="timeslot">
                {{ timeslot.start }}
                <span class="to">-</span>
                {{ timeslot.end }}
            </div>
            <div class="timeslot">
                {{ timeslot.offset }}
                <span v-if="maintenance.timezone !== 'UTC'">{{ maintenance.timezone }}</span>
            </div>
        </div>
    </div>
</template>

<script>
import { describeTimeslot } from "@/util/timeslot";

export default {
    props: {
        maintenance: {
            type: Object,
            required: true,
        },
    },
    computed: {
        timeslot() {
            const { timeslotList, timezone, strategy } = this.maintenance;
            return describeTimeslot(timeslotList[0], timezone, strategy);
        },
    },
};
</script>

<style lang="scss">
@import "../assets/vars.scss";

.timeslot {
    margin-top: 5px;
    display: inline-block;
    font-size: 14px;
    background-color: white;
    border-radius: 20px;
    padding: 0 10px;
    margin-right: 5px;

    .to {
        margin: 0 6px;
    }

    .dark & {
        color: white;
        background-color: $dark-border-color;
    }
}
</style>
