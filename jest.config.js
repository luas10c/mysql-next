import { defineConfig } from 'jest'

export default defineConfig({
  extensionsToTreatAsEsm: ['.ts'],
  testMatch: ['<rootDir>/tests/unit/**/*.spec.ts'],
  testEnvironment: 'node',
  transform: {
    '^.+\\.(t|j)sx?$': ['@oxsun/jest', { sourcemap: false }]
  },
  moduleNameMapper: {
    '^#/(.*)$': '<rootDir>/src/$1',
    '^~/(.*)$': '<rootDir>/tests/$1'
  },
  coverageThreshold: {
    global: {
      branches: 95,
      functions: 95,
      lines: 95,
      statements: 95
    }
  }
})
