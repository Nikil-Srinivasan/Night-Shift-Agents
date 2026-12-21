import js from "@eslint/js";
import globals from "globals";

export default [
  { ignores: ["coverage/", "workdir/", "state/", ".omega/", "docs/demo/video/out/"] },
  js.configs.recommended,
  { languageOptions: { globals: globals.node } },
];
