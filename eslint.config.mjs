import { FlatCompat } from "@eslint/eslintrc";

const compat = new FlatCompat({ baseDirectory: import.meta.dirname });

const eslintConfig = [
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    // RSC boundary enforcement (docs/architecture.md §2): components may
    // import lib/ and (as the sanctioned mutation path) @/server/actions,
    // but never the server internals (db, engine, auth, env).
    files: ["src/components/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@/server/db", "@/server/db/*",
                "@/server/checks", "@/server/checks/*",
                "@/server/auth", "@/server/auth/*",
                "@/server/github", "@/server/github/*",
                "@/server/llm", "@/server/llm/*",
                "@/server/pdf", "@/server/pdf/*",
                "@/server/email", "@/server/email/*",
                "@/server/report", "@/server/report/*",
                "@/server/ratelimit",
                "@/server/stripe", "@/server/stripe/*",
                "@/db", "@/db/*",
              ],
              message:
                "components/ must not import server internals; data flows through lib/ loaders, mutations through @/server/actions.",
            },
          ],
        },
      ],
    },
  },
  {
    ignores: ["node_modules/**", ".next/**", "out/**", "next-env.d.ts", "data/**"],
  },
];

export default eslintConfig;
