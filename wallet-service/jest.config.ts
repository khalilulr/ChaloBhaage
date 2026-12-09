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
    'src/modules/ledger/**/*.ts',
    'src/modules/holds/**/*.ts',
    'src/modules/shop/**/*.ts',
    'src/modules/events/**/*.ts',
    'src/modules/jobs/**/*.ts',
    '!src/**/*.spec.ts',
    '!src/**/*.module.ts',
  ],
  coverageDirectory: './coverage',
  testEnvironment: 'node',
};

export default config;
