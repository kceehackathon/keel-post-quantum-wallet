// The one lint rule that matters here: the APP document may never import the Approver's key-handling code.
// (the test unit.app_bundle_never_imports_approver_modules checks this rule fires, and separately scans the built bundle.)
import tseslint from "typescript-eslint";

/** Imports the app document must never make. */
export const APP_FORBIDDEN = [
  { group: ["keel-sdk/approver", "keel-sdk/approver.cjs"], message: "Approver-only SDK entry: the app document must never load the Approver key code." },
  { group: ["**/approver/core*", "**/approver/index*", "**/sdk/keel/approver", "**/sdk/keel/approver/", "**/envelope*", "**/sheet*"], message: "Approver-only SDK module (strong key, envelope or recovery sheet)." },
  { group: ["hash-wasm", "hash-wasm/*", "@scure/bip39", "@scure/bip39/*"], message: "Key-derivation / recovery-word libraries belong to the Approver document only." },
  { group: ["**/src/approver/**", "../approver/*", "../../approver/*", "./approver/*", "../approver", "../../approver"], message: "src/approver/** is the Approver document; the app cannot import it." },
];

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**", "vendor/**", "scripts/**", "test/**"] },
  {
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
    rules: {},
  },
  {
    files: ["src/app/**/*.{ts,tsx}", "src/shared/**/*.{ts,tsx}"],
    rules: { "no-restricted-imports": ["error", { patterns: APP_FORBIDDEN }] },
  },
);
