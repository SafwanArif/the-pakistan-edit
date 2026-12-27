import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const LAZY_EXPORT_PATHS = [
  {
    name: "jszip",
    message: "AGENTS.md bundle isolation: import jszip lazily inside exportEngine.tsx or videoExportEngine.tsx.",
  },
  {
    name: "html-to-image",
    message: "AGENTS.md bundle isolation: import html-to-image lazily inside export engines / domCaptureSession.tsx.",
  },
];

const NO_SERVER_PATTERNS = [
  {
    group: ["@/lib/server/**", "../lib/server/**", "../../lib/server/**", "../../../lib/server/**"],
    message: "Client bundle isolation: do not import server-only modules from client code.",
  },
];

const NO_NEWS_IN_CAROUSEL = [
  {
    name: "@/types/news",
    message: "Bundle isolation: Carousel & Landing modules must import from @/types/carousel and @/utils/primitives.",
  },
];

const CAROUSEL_AND_LANDING_FILES = [
  "src/app/page.tsx",
  "src/app/layout.tsx",
  "src/app/not-found.tsx",
  "src/app/error.tsx",
  "src/app/global-error.tsx",
  "src/app/LandingLogo.tsx",
  "src/app/admin/page.tsx",
  "src/app/admin/components/CarouselStudio.tsx",
  "src/app/admin/components/CommandRibbonMenu.tsx",
  "src/app/admin/components/DraftForm.tsx",
  "src/app/admin/components/EditorialField.tsx",
  "src/app/admin/components/EditorialTools.tsx",
  "src/app/admin/components/ExportOverlay.tsx",
  "src/app/admin/components/FocalSlider.tsx",
  "src/app/admin/components/FocalToolkit.tsx",
  "src/app/admin/components/OmniPreviewGrid.tsx",
  "src/app/admin/components/SelectionPopover.tsx",
  "src/app/admin/components/StudioPrimitives.tsx",
  "src/app/admin/components/UnifiedAssetToolbar.tsx",
  "src/app/admin/hooks/useAssetManager.ts",
  "src/app/admin/hooks/useBufferedInput.ts",
  "src/app/admin/hooks/useContainerScale.ts",
  "src/app/admin/hooks/useDebouncedIdbSave.ts",
  "src/app/admin/hooks/useEditorialSelection.ts",
  "src/app/admin/hooks/useEditorialState.ts",
  "src/app/admin/hooks/useElasticFieldFocus.ts",
  "src/app/admin/hooks/useExportController.ts",
  "src/app/admin/hooks/useMediaQuery.ts",
  "src/app/admin/utils/carouselDataAccessors.ts",
  "src/app/admin/utils/domUtils.ts",
  "src/app/admin/utils/exportEngine.tsx",
  "src/app/admin/utils/exportStatus.ts",
  "src/app/admin/utils/storageKeys.ts",
  "src/app/admin/utils/textUtils.ts",
  "src/components/templates/NewsCard/**",
  "src/components/templates/TPEVectorLogo.tsx",
];

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  globalIgnores([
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
  // General client code (excluding the 3 lazily-loaded export engines): forbid lazy export libs + server modules
  {
    files: ["src/components/**", "src/utils/**", "src/lib/**", "src/app/admin/components/**", "src/app/admin/hooks/**", "src/app/admin/utils/**"],
    ignores: [
      "**/__tests__/**",
      "src/lib/server/**",
      "src/app/admin/utils/domCaptureSession.tsx",
      "src/app/admin/utils/videoExportEngine.tsx",
      ...CAROUSEL_AND_LANDING_FILES,
      "src/app/admin/components/VideoStudio.tsx",
    ],
    rules: {
      "no-restricted-imports": ["error", { paths: LAZY_EXPORT_PATHS, patterns: NO_SERVER_PATTERNS }],
    },
  },
  // Lazy export engines (allowed to import jszip / html-to-image): forbid server modules
  {
    files: ["src/app/admin/utils/domCaptureSession.tsx", "src/app/admin/utils/videoExportEngine.tsx"],
    rules: {
      "no-restricted-imports": ["error", { patterns: NO_SERVER_PATTERNS }],
    },
  },
  // Carousel & Landing modules (except CarouselStudio itself): forbid lazy export libs + @/types/news + server modules
  {
    files: CAROUSEL_AND_LANDING_FILES.filter((f) => f !== "src/app/admin/components/CarouselStudio.tsx" && f !== "src/app/admin/utils/exportEngine.tsx"),
    rules: {
      "no-restricted-imports": ["error", { paths: [...LAZY_EXPORT_PATHS, ...NO_NEWS_IN_CAROUSEL], patterns: NO_SERVER_PATTERNS }],
    },
  },
  // Carousel lazy export engine (allowed to import jszip): forbid @/types/news + server modules
  {
    files: ["src/app/admin/utils/exportEngine.tsx"],
    rules: {
      "no-restricted-imports": ["error", { paths: NO_NEWS_IN_CAROUSEL, patterns: NO_SERVER_PATTERNS }],
    },
  },
  // CarouselStudio root: forbid lazy export libs + @/types/news + server modules + VideoStudio
  {
    files: ["src/app/admin/components/CarouselStudio.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [...LAZY_EXPORT_PATHS, ...NO_NEWS_IN_CAROUSEL],
          patterns: [
            ...NO_SERVER_PATTERNS,
            { group: ["*VideoStudio*"], message: "AGENTS.md bundle isolation: keep CarouselStudio isolated from VideoStudio." },
          ],
        },
      ],
    },
  },
  // VideoStudio root: forbid lazy export libs + server modules + CarouselStudio
  {
    files: ["src/app/admin/components/VideoStudio.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: LAZY_EXPORT_PATHS,
          patterns: [
            ...NO_SERVER_PATTERNS,
            { group: ["*CarouselStudio*"], message: "AGENTS.md bundle isolation: keep VideoStudio isolated from CarouselStudio." },
          ],
        },
      ],
    },
  },
]);

export default eslintConfig;
