import type { Config } from 'jest';

const config: Config = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '.',
  testRegex: '.*\\.spec\\.ts$',
  transform: {
    '^.+\\.(t|j)s$': 'ts-jest',
  },
  collectCoverageFrom: [
    'src/domain/risk/**/*.ts',
    '!src/domain/risk/types.ts',
    '!src/domain/risk/detectors/index.ts',
    '!src/domain/risk/evaluation-harness.ts',
    '!src/**/*.spec.ts',
    '!src/**/*.module.ts',
  ],
  coverageThreshold: {
    global: {
      branches: 90,
      functions: 90,
      lines: 90,
      statements: 90,
    },
    './src/domain/risk/': {
      branches: 90,
      functions: 90,
      lines: 90,
      statements: 90,
    },
  },
  coverageDirectory: './coverage',
  testEnvironment: 'node',
};

export default config;
