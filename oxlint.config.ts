import preset from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

import baseline from "./scripts/lint/baseline.json" with { type: "json" };

// IGLO_LINT_NO_BASELINE=1 shows the debt that the baseline hides (see docs/lint.md).
const baselineOverrides = process.env.IGLO_LINT_NO_BASELINE
    ? []
    : Object.entries(baseline).map(([rule, { files }]) => ({ files, rules: { [rule]: "off" as const } }));

export default defineConfig({
    ...preset,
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
        // There is no React here; the rule reads Vue composables (useX) as React hooks.
        "react/rules-of-hooks": "off",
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
        ...baselineOverrides,
    ],
});
