import { defineConfig } from 'jest'

export default defineConfig({
  maxWorkers: 1,
  projects: [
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
      }
    }
  ]
})
