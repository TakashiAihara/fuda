import { describe, expect, it } from 'vitest';
import { EMBEDDED, testDatabaseTarget } from './database.ts';

describe('testDatabaseTarget', () => {
  it('passes a disposable PostgreSQL URL through', () => {
    const url = 'postgres://fuda:fuda@localhost:5432/fuda_test';

    expect(testDatabaseTarget({ FUDA_TEST_DATABASE_URL: url })).toBe(url);
  });

  it('refuses a database not named for tests, as the suites always have', () => {
    expect(() =>
      testDatabaseTarget({ FUDA_TEST_DATABASE_URL: 'postgres://fuda:fuda@localhost:5432/fuda' }),
    ).toThrow('not named for it');
  });

  it('refuses the database the server itself is configured with', () => {
    const url = 'postgres://fuda:fuda@localhost:5432/fuda_test';

    expect(() => testDatabaseTarget({ FUDA_TEST_DATABASE_URL: url, FUDA_DATABASE_URL: url })).toThrow(
      'reaches the same database as FUDA_DATABASE_URL',
    );
  });

  it('takes embedded, which destroys nothing on disk, without the check', () => {
    expect(testDatabaseTarget({ FUDA_TEST_DATABASE_URL: EMBEDDED })).toBe('embedded');
  });

  it('is unset when the variable is', () => {
    expect(testDatabaseTarget({})).toBeUndefined();
  });
});
