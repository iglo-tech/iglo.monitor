import { ref, computed, watch } from "vue";
import type { Router } from "vue-router";

const system = ref(window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
const userTheme = ref(localStorage.getItem("theme") || "auto");
const userHeartbeatBar = ref(localStorage.getItem("heartbeatBarTheme") || "normal");
const styleElapsedTime = ref(localStorage.getItem("styleElapsedTime") || "no-line");
const path = ref("");

let initialized = false;

/** Update the theme color meta tag */
function updateThemeColorMeta() {
    const themeColor = document.querySelector("#theme-color");
    if (!themeColor) {
        return;
    }

    if (theme.value === "dark") {
        themeColor.setAttribute("content", "#161B22");
    } else {
        themeColor.setAttribute("content", "#5cdd8b");
    }
}

const theme = computed(() => {
    if (path.value === "") {
        return "light";
    }

    if (userTheme.value === "auto") {
        return system.value;
    }
    return userTheme.value;
});

const isDark = computed(() => theme.value === "dark");

/** Initialize theme watchers and body classes (call once at app startup). */
export function initTheme(router: Router) {
    if (initialized) {
        return;
    }
    initialized = true;

    watch(
        () => router.currentRoute.value.fullPath,
        (fullPath) => {
            path.value = fullPath;
        },
        { immediate: true }
    );

    watch(userTheme, (to) => {
        localStorage.theme = to;
    });

    watch(styleElapsedTime, (to) => {
        localStorage.styleElapsedTime = to;
    });

    watch(userHeartbeatBar, (to) => {
        localStorage.heartbeatBarTheme = to;
    });

    watch(theme, (to, from) => {
        if (from) {
            document.body.classList.remove(from);
        }
        document.body.classList.add(to);
        updateThemeColorMeta();
    });

    document.body.classList.add(theme.value);
    updateThemeColorMeta();
}

/** Theme state and helpers shared across the app. */
export function useTheme() {
    return {
        system,
        userTheme,
        userHeartbeatBar,
        styleElapsedTime,
        path,
        theme,
        isDark,
        updateThemeColorMeta,
    };
}
