<template>
    <h1 class="mb-3">{{ title }}</h1>
    <div class="shadow-box mb-3" role="status">
        <span class="d-flex align-items-center justify-content-center text-center my-3">{{ message }}</span>
    </div>
    <router-link :to="backTo" class="btn btn-normal">{{ backLabel }}</router-link>
</template>

<script lang="ts">
import { defineComponent } from "vue";

/** A page of something that does not exist or could not be loaded, with a way back. */
export default defineComponent({
    props: {
        title: { type: String, required: true },
        message: { type: String, required: true },
        backTo: { type: String, required: true },
        backLabel: { type: String, required: true },
    },
});
</script>
