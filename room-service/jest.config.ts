import type { Config } from 'jest';

const config: Config = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '.',
  testRegex: '.*\\.spec\\.ts$',
  transform: {
    '^.+\\.(t|j)s$': 'ts-jest',
  },
  collectCoverageFrom: [
    'src/common/config/**/*.ts',
    'src/common/guards/**/*.ts',
    'src/domain/**/*.ts',
    'src/modules/rooms/**/*.ts',
    'src/modules/ws/**/*.ts',
    'src/modules/events/**/*.ts',
    'src/modules/jobs/**/*.ts',
    'src/modules/jobs/**/*.ts',
    '!src/**/*.spec.ts',
    '!src/**/*.module.ts',
  ],
  coverageDirectory: './coverage',
  coverageProvider: 'v8',
  testEnvironment: 'node',
};

export default config;
