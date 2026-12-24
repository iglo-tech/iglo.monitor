<template>
    <div class="d-flex flex-wrap align-items-baseline gap-3">
        <h1 class="mb-3">{{ title }}</h1>
        <span role="status" class="text-muted">{{ slow ? $t("Loading...") : "" }}</span>
    </div>
    <div :aria-busy="loading">
        <div :inert="loading" :class="{ 'opacity-50': slow }">
            <slot />
        </div>
    </div>
</template>

<script lang="ts">
import { defineComponent, onBeforeUnmount, ref, watch } from "vue";

/**
 * A page heading and its form, which takes no input while the saved values are on their way, because they would replace
 * what was entered.
 */
export default defineComponent({
    props: {
        title: { type: String, required: true },
        loading: { type: Boolean, required: true },
    },
    setup(props) {
        const slow = ref(false);
        let timer: ReturnType<typeof setTimeout> | undefined;

        watch(
            () => props.loading,
            (loading) => {
                clearTimeout(timer);
                slow.value = false;
                if (loading) {
                    // A usual answer is faster, and the form should not flicker for it.
                    timer = setTimeout(() => (slow.value = true), 500);
                }
            },
            { immediate: true }
        );
        onBeforeUnmount(() => clearTimeout(timer));

        return { slow };
    },
});
</script>
