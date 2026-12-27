import { defineConfig } from "vite-plus";

export default defineConfig({
  staged: {
    "*": "vp check --fix",
  },
  fmt: {
    ignorePatterns: ["**/*.as.d.ts", "**/*.as.js", "**/atscript.d.ts", "**/dist/**"],
  },
  lint: {
    ignorePatterns: ["scripts/*", "**/*.as", "**/dist/**"],
    categories: {
      correctness: "error",
      suspicious: "warn",
      perf: "warn",
      style: "off",
      pedantic: "off",
      restriction: "off",
      nursery: "off",
    },
    options: { typeAware: true, typeCheck: true },
    rules: {
      "no-explicit-any": "off",
      "no-this-alias": "warn",
      "no-empty-function": "off",
      "no-inferrable-types": "off",
      "no-implied-eval": "off",
      "no-unsafe-type-assertion": "off",
      // its autofix turns `x !== false` into `x`, also where `x` may be absent
      "no-unnecessary-boolean-literal-compare": "off",
      "no-shadow": "off",
      "no-await-in-loop": "off",
      "no-useless-constructor": "off",
      "no-underscore-dangle": "off",
      // `void x` runs a getter for its check, or marks a value as unused on purpose
      "no-meaningless-void-operator": "off",
      // a status number for `EHttpStatusCode` or a test double is no hazard here
      "no-unsafe-class-instance-assignment": "off",
      "no-unsafe-enum-assignment": "off",
    },
  },
});
