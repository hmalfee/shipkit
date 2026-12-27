import { defineConfig } from 'oxlint';

import base, {
    defaultNoRestrictedSyntaxRules,
} from '@shipkit/oxlint-config/base';

export default defineConfig({
    extends: [base],
    jsPlugins: [
        { name: 'shipkit-auth', specifier: '@shipkit/auth/eslint' },
        { name: 'shipkit-rpc', specifier: '@shipkit/rpc/eslint' },
    ],
    overrides: [
        {
            files: ['src/**/*.ts'],
            rules: {
                'shipkit-auth/no-direct-auth-tables': [
                    'error',
                    {
                        sources: ['@shipkit/db/pg/schema/auth'],
                    },
                ],
            },
        },
        {
            files: ['src/api/**/*.ts'],
            rules: {
                'eslint-js/no-restricted-syntax': [
                    'error',
                    ...defaultNoRestrictedSyntaxRules,
                ],
            },
        },
        {
            files: ['src/api/router/**/*.ts'],
            rules: {
                'shipkit-rpc/no-direct-throw': 'error',
            },
        },
    ],
});
