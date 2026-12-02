import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "tools/**",
    "coverage/**",
  ]),
  {
    rules: {
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],
      eqeqeq: ["error", "smart"],
    },
  },
  {
    files: ["src/components/**", "src/utils/**", "src/lib/**", "src/app/admin/components/**", "src/app/admin/hooks/**"],
    ignores: ["**/__tests__/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "jszip",
              message: "AGENTS.md bundle isolation: import jszip lazily inside exportEngine.tsx or videoExportEngine.tsx.",
            },
            {
              name: "html-to-image",
              message: "AGENTS.md bundle isolation: import html-to-image lazily inside export engines / domCaptureSession.tsx.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/app/admin/components/CarouselStudio.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [{ group: ["*VideoStudio*"], message: "AGENTS.md bundle isolation: keep CarouselStudio isolated from VideoStudio." }],
        },
      ],
    },
  },
  {
    files: ["src/app/admin/components/VideoStudio.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [{ group: ["*CarouselStudio*"], message: "AGENTS.md bundle isolation: keep VideoStudio isolated from CarouselStudio." }],
        },
      ],
    },
  },
]);

export default eslintConfig;
