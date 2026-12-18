import js from "@eslint/js";
import globals from "globals";

export default [
  { ignores: ["coverage/", "workdir/", "state/", ".omega/"] },
  js.configs.recommended,
  { languageOptions: { globals: globals.node } },
];
