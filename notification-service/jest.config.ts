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
    'src/modules/push/**/*.ts',
    'src/modules/notifications/**/*.ts',
    'src/modules/devices/**/*.ts',
    'src/modules/prefs/**/*.ts',
    'src/modules/events/**/*.ts',
    '!src/**/*.spec.ts',
    '!src/**/*.module.ts',
  ],
  coverageDirectory: './coverage',
  testEnvironment: 'node',
};

export default config;
