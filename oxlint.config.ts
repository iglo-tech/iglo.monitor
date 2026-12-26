import { readFileSync, statSync } from "node:fs";
import preset from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

import baseline from "./scripts/lint/baseline.json" with { type: "json" };
import { parseStrictList } from "./scripts/typecheck/strict-list";

// IGLO_LINT_NO_BASELINE=1 shows the debt that the baseline hides (see docs/lint.md).
const baselineOverrides = process.env.IGLO_LINT_NO_BASELINE
    ? []
    : Object.entries(baseline).map(([rule, { files }]) => ({ files, rules: { [rule]: "off" as const } }));

const packageRoots = ["effect", "@effect/platform-bun"].map((name) => ({
    name,
    message: "Import the module by its path, such as effect/Effect. See docs/effect.md.",
}));

const backendRoots = ["src/server", "src/db"];

// The rewritten files and directories are the ones the typecheck ratchet holds to strict (docs/typecheck.md). The
// Effect rules apply to their backend part; the Vue frontend does not use Effect.
const strictList = readFileSync(new URL("scripts/typecheck/strict-directories.txt", import.meta.url), "utf8");
const rewrittenBackend = parseStrictList(strictList).flatMap((entry) =>
    backendRoots.flatMap((root) => {
        if (`${entry}/`.startsWith(`${root}/`)) {
            const file = statSync(new URL(entry, import.meta.url), { throwIfNoEntry: false })?.isFile();
            return [file ? entry : `${entry}/**`];
        }
        return root.startsWith(`${entry}/`) ? [`${root}/**`] : [];
    })
);

export default defineConfig({
    ...preset,
    jsPlugins: [...(preset.jsPlugins ?? []), "./scripts/lint/guardrails.ts"],
    rules: {
        ...preset.rules,
        // The typecheck ratchet counts and ceilings @ts-nocheck (docs/typecheck.md).
        "typescript/ban-ts-comment": ["error", { "ts-nocheck": false }],
        // Empty catch blocks are a deliberate "best effort" pattern here, kept from the previous config.
        "no-empty": ["error", { allowEmptyCatch: true }],
        // Sanitizers and protocol parsers match control characters on purpose.
        "no-control-regex": "off",
        // Type-aware lint reads tsconfig with strict off, so it calls assertions unnecessary that the strict
        // typecheck ratchet requires. Turn it on again with strict (#120).
        "typescript/no-unnecessary-type-assertion": "off",
        // Namespace imports by path keep the executable small; the package roots load everything (docs/effect.md).
        "import/no-namespace": ["error", { ignore: ["effect/**", "@effect/**"] }],
        "no-restricted-imports": ["error", { paths: packageRoots }],
        // There is no React here; the rule reads Vue composables (useX) as React hooks.
        "react/rules-of-hooks": "off",
        "iglo/no-reexport": "error",
        "iglo/no-relative-src-import": "error",
    },
    overrides: [
        ...(preset.overrides ?? []),
        // The preset allows `any` in tests, but nothing else catches it (#225).
        {
            files: ["**/*.{test,spec,integration,e2e}.{ts,tsx,mts,cts}", "**/__tests__/**/*.{ts,tsx,mts,cts}"],
            rules: { "typescript/no-explicit-any": "error" },
        },
        // Command-line tools and tests report through the console.
        { files: ["scripts/**", "test/**"], rules: { "no-console": "off" } },
        // The page has no logger: what fails there shows only in the console of the browser.
        {
            files: ["src/{composables,stores,util}/**/*.ts", "src/main.ts", "src/serviceWorker.ts"],
            rules: { "no-console": ["error", { allow: ["error"] }] },
        },
        // Frontend composables and stores hold module state on purpose, and scripts and tests end with their run.
        { files: backendRoots.map((root) => `${root}/**`), rules: { "iglo/no-global-state": "error" } },
        ...(rewrittenBackend.length > 0
            ? [
                  {
                      files: rewrittenBackend,
                      rules: {
                          "iglo/no-process-env": "error" as const,
                          "iglo/no-raw-async": "error" as const,
                          "iglo/no-throw": "error" as const,
                      },
                  },
              ]
            : []),
        // The Promise edge of the notifications: callers that are not rewritten yet await these and catch what they throw.
        {
            files: [
                "src/server/http-client.ts",
                "src/server/notification.ts",
                "src/server/notification-provider-registry.ts",
            ],
            rules: { "iglo/no-raw-async": "off", "iglo/no-throw": "off" },
        },
        // The connection itself. The Sqlite service and the code that is not rewritten yet share it.
        {
            files: ["src/server/sqlite-store.ts"],
            rules: { "iglo/no-raw-async": "off", "iglo/no-throw": "off" },
        },
        // Examples that users copy into their own project, which has no Effect.
        { files: ["src/server/assets/push-examples/**"], rules: { "iglo/no-raw-async": "off" } },
        // The one reader of NODE_ENV, which must stay a literal for the build, and the defaults that child processes
        // inherit. Everything else is in the config service.
        { files: ["src/server/runtime-flags.ts"], rules: { "iglo/no-process-env": "off" } },
        // The text of these errors is shown as it is. `failWith` accepts only a text that is written in the code.
        {
            files: ["src/server/notifications/providers/**"],
            rules: {
                "no-restricted-imports": [
                    "error",
                    {
                        paths: [
                            ...packageRoots,
                            {
                                name: "@/server/notification-error",
                                message: "Fail with `failWith`. See docs/effect.md.",
                            },
                            {
                                name: "@/server/notifications/delivery-failed",
                                importNames: ["DeliveryFailed"],
                                message: "Fail with `failWith`. See docs/effect.md.",
                            },
                        ],
                    },
                ],
            },
        },
        ...baselineOverrides,
    ],
});
