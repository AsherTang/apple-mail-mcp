/** @type {import('jest').Config} */
export default {
  extensionsToTreatAsEsm: ['.ts'],
  testEnvironment: './jest-env.cjs',
  transform: {
    '^.+\\.ts$': [
      '@swc/jest',
      {
        jsc: { parser: { syntax: 'typescript' }, target: 'es2020' },
        module: { type: 'es6' },
      },
    ],
  },
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
  transformIgnorePatterns: ['node_modules/'],
  testMatch: ['<rootDir>/src/**/*.test.ts'],
  testPathIgnorePatterns: ['/node_modules/', '/dist/'],
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.test.ts',
    '!src/**/__fixtures__/**',
    // Thin wiring (process entry, admin CLI, ESM-only WebAuthn import); the
    // logic they call is covered by the other tests.
    '!src/http/main.ts',
    '!src/http/admin.ts',
    '!src/http/webauthn.ts',
  ],
  coverageReporters: ['text-summary'],
  coverageThreshold: {
    global: { statements: 90, branches: 78, functions: 90, lines: 90 },
  },
};
