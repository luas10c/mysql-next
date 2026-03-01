import { defineConfig } from 'jest'

export default defineConfig({
  projects: [
    {
      displayName: 'unit',
      testMatch: ['<rootDir>/tests/unit/**/*.spec.ts'],
      transform: {
        '^.+\\.(t|j)sx?$': '@swc/jest'
      },
      moduleNameMapper: {
        '^#/(.*)$': '<rootDir>/src/$1',
        '^~/(.*)$': '<rootDir>/tests/$1'
      }
    },
    {
      displayName: 'integration',
      testMatch: ['<rootDir>/tests/integration/**/*.spec.ts'],
      testEnvironment: '<rootDir>/tests/environment.ts',
      transform: {
        '^.+\\.(t|j)sx?$': '@swc/jest'
      },
      moduleNameMapper: {
        '^#/(.*)$': '<rootDir>/src/$1',
        '^~/(.*)$': '<rootDir>/tests/$1'
      },
      maxWorkers: 1
    }
  ]
})
