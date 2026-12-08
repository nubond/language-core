const js = require('@eslint/js');
const tseslint = require('typescript-eslint');
const { defineConfig, globalIgnores } = require('eslint/config');

// Same rules as the VS Code extension's config, where this code lived before.
module.exports = defineConfig([
    globalIgnores(['dist/**', 'coverage/**', 'node_modules/**']),
    {
        files: ['**/*.ts'],
        extends: [js.configs.recommended, tseslint.configs.recommended],
        languageOptions: {
            ecmaVersion: 2020,
            sourceType: 'module',
        },
        rules: {
            // Underscore-prefixed names are deliberate placeholders.
            '@typescript-eslint/no-unused-vars': ['error', {
                argsIgnorePattern: '^_',
                varsIgnorePattern: '^_',
                caughtErrorsIgnorePattern: '^_',
            }],
            // A few seams genuinely need `any` to reach internal TypeScript
            // API shapes. Keep them visible as warnings rather than either
            // failing the build or hiding them.
            '@typescript-eslint/no-explicit-any': 'warn',
        },
    },
]);
