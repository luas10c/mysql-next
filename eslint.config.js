import { defineConfig, globalIgnores } from 'eslint/config'

import globals from 'globals'

import js from '@eslint/js'
import ts from 'typescript-eslint'

import stylistic from '@stylistic/eslint-plugin'

import jest from 'eslint-plugin-jest'

export default defineConfig([
  globalIgnores(['node_modules', 'dist']),
  js.configs.recommended,
  ts.configs.recommended,
  {
    name: 'node/globals',
    languageOptions: {
      globals: {
        ...globals.node
      }
    }
  },
  {
    name: 'stylistic/customize',
    ...stylistic.configs.customize({
      indent: 2,
      quotes: 'single',
      quoteProps: 'consistent',
      semi: false,
      commaDangle: 'never',
      maxLen: 80,
      arrowParens: 'always',
      objectCurlySpacing: true,
      useTabs: false
    })
  },
  {
    name: 'jest/recommended',
    files: ['**/*.{test,spec}.ts'],
    languageOptions: {
      globals: {
        ...globals.jest
      }
    },
    ...jest.configs['flat/recommended']
  }
])
