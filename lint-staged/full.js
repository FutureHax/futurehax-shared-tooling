module.exports = {
  "**/node_modules/**": () => [],

  "**/*.{js,mjs,cjs}": ["prettier --write", "eslint --fix"],
  "**/*.{json,yaml,yml}": ["prettier --write"],
  "**/*.{css,scss,less}": ["prettier --write"],
  "**/*.md": ["prettier --write"],

  "package.json": () => [
    "lockfile-lint --path package-lock.json --type npm --allowed-hosts npm --validate-https",
  ],
};
