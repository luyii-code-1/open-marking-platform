import {createRequire} from 'node:module';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import type {FlatXoConfig, XoConfigItem} from 'xo';

const require = createRequire(import.meta.url);
const xoPackageDirectory = path.resolve(path.dirname(require.resolve('xo')), '..');
const eslintConfigXoPath = require.resolve('eslint-config-xo', {paths: [xoPackageDirectory]});
const {default: eslintConfigXo} = await import(pathToFileURL(eslintConfigXoPath).href) as {
	default: () => Array<{rules?: Record<string, unknown>}>;
};

const keptNonStylisticRules = new Set([
	'curly',
	'import-x/newline-after-import',
	'unicode-bom',
	'unicorn/empty-brace-spaces',
	'xo/import-specifier-newline',
]);

const disabledRules: NonNullable<XoConfigItem['rules']> = {};
for (const entry of eslintConfigXo()) {
	for (const ruleName of Object.keys(entry.rules ?? {})) {
		if (ruleName.startsWith('@stylistic/') || keptNonStylisticRules.has(ruleName)) {
			continue;
		}

		disabledRules[ruleName] = 'off';
	}
}

const xoConfig: FlatXoConfig = [
	{
		ignores: [
			'dist/**',
			'node_modules/**',
			'public/**',
			'tools/**',
			'**/*.{js,jsx,mjs,cjs,json,jsonc,json5,css,html,md}',
		],
	},
	{
		space: false,
		semicolon: true,
	},
	{
		files: ['**/*.{ts,tsx,mts,cts}'],
		languageOptions: {
			parserOptions: {
				project: false,
				projectService: false,
			},
		},
		rules: {
			...disabledRules,
		},
	},
];

export default xoConfig;
