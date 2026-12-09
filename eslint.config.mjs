import prettier from "eslint-config-prettier";
import withNuxt from "./.nuxt/eslint.config.mjs";

// Prettier last, so it turns off ESLint rules that fight its formatting
export default withNuxt({ ignores: [".worktrees/**", "canva-app/**"] }).append(
  prettier,
);
