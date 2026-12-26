import { ref, watch } from "vue";
import { currentLocale, i18n } from "@/i18n";
import { setDurationFormatLocale, setPageLocale } from "@/util-frontend";

const langModules = import.meta.glob<{ default: Record<string, string> }>("../lang/*.json");

const language = ref(currentLocale());

let initialized = false;

/** Change the application language */
async function changeLang(lang: string) {
    const message = (await langModules["../lang/" + lang + ".json"]()).default;
    i18n.global.setLocaleMessage(lang, message);
    i18n.global.locale = lang;
    localStorage.locale = lang;
    setPageLocale();
    setDurationFormatLocale(lang);
}

/** Initialize language watcher and load non-English locale (call once at app startup). */
export function initLang() {
    if (initialized) {
        return;
    }
    initialized = true;

    if (language.value !== "en") {
        void changeLang(language.value);
    }

    watch(language, async (lang) => {
        await changeLang(lang);
    });
}

/** Language state and helpers shared across the app. */
export function useLang() {
    return {
        language,
        changeLang,
    };
}
