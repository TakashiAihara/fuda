import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.ts';

const url = 'postgres://fuda:fuda@localhost:5432/fuda';

describe('loadConfig', () => {
  it('needs only the database connection', () => {
    const config = loadConfig({ FUDA_DATABASE_URL: url });

    expect(config).toEqual({
      databaseUrl: url,
      dataDir: null,
      port: 8787,
      baseUrl: 'http://localhost:8787',
      personIdentity: 'person',
      pickupMinIntervalMs: 1_800_000,
      pickupStaleAfterMs: 1_800_000,
      notifyTarget: 'none',
      notifyWebhookUrl: null,
      notifyContent: 'count',
      notifyBatchWindowMs: 60_000,
      notifyReminderAfterMs: 14_400_000,
      activityRetentionMs: 2_592_000_000,
    });
  });

  it('takes every value from the environment when given', () => {
    const config = loadConfig({
      FUDA_DATABASE_URL: url,
      FUDA_PORT: '9000',
      FUDA_BASE_URL: 'https://fuda.example.internal',
      FUDA_PERSON_IDENTITY: 'takashi',
      FUDA_PICKUP_MIN_INTERVAL: '10m',
      FUDA_PICKUP_STALE_AFTER: '3h',
      FUDA_NOTIFY_TARGET: 'webhook',
      FUDA_NOTIFY_WEBHOOK_URL: 'https://hooks.example.internal/fuda',
      FUDA_NOTIFY_CONTENT: 'summary',
      FUDA_NOTIFY_BATCH_WINDOW: '90s',
      FUDA_NOTIFY_REMINDER_AFTER: '2h',
      FUDA_ACTIVITY_RETENTION: '7d',
    });

    expect(config).toEqual({
      databaseUrl: url,
      dataDir: null,
      port: 9000,
      baseUrl: 'https://fuda.example.internal',
      personIdentity: 'takashi',
      pickupMinIntervalMs: 600_000,
      pickupStaleAfterMs: 10_800_000,
      notifyTarget: 'webhook',
      notifyWebhookUrl: 'https://hooks.example.internal/fuda',
      notifyContent: 'summary',
      notifyBatchWindowMs: 90_000,
      notifyReminderAfterMs: 7_200_000,
      activityRetentionMs: 604_800_000,
    });
  });

  it('takes a data directory in place of the connection', () => {
    const config = loadConfig({ FUDA_DATA_DIR: '/srv/fuda-data' });

    expect(config.databaseUrl).toBeNull();
    expect(config.dataDir).toBe('/srv/fuda-data');
  });

  it('reads an empty connection as unset, beside a data directory', () => {
    expect(loadConfig({ FUDA_DATABASE_URL: '', FUDA_DATA_DIR: '/srv/fuda-data' }).databaseUrl).toBeNull();
  });

  it('refuses a connection and a data directory together', () => {
    expect(() => loadConfig({ FUDA_DATABASE_URL: url, FUDA_DATA_DIR: '/srv/fuda-data' })).toThrow(
      'and FUDA_DATA_DIR are both set',
    );
  });

  it('refuses neither, naming both', () => {
    expect(() => loadConfig({})).toThrow('FUDA_DATABASE_URL: is required unless FUDA_DATA_DIR is set');
  });

  it.each(['', '   '])(
    'refuses a blank data directory %j, without calling the connection missing',
    (value) => {
      try {
        loadConfig({ FUDA_DATA_DIR: value });
        expect.unreachable('a blank data directory must not load');
      } catch (error) {
        expect((error as ConfigError).problems).toEqual(['FUDA_DATA_DIR: is empty']);
      }
    },
  );

  it.each(['memory://', 'memory://fuda', 'MEMORY://fuda', 'idb://fuda', 'file:///srv/fuda'])(
    'refuses %s, which is not a directory on disk',
    (value) => {
      expect(() => loadConfig({ FUDA_DATA_DIR: value })).toThrow('FUDA_DATA_DIR: is a URL, not a directory');
    },
  );

  it('takes a relative data directory and one with a colon that is not a scheme', () => {
    expect(loadConfig({ FUDA_DATA_DIR: 'fuda-data' }).dataDir).toBe('fuda-data');
    expect(loadConfig({ FUDA_DATA_DIR: '/srv/fuda:2' }).dataDir).toBe('/srv/fuda:2');
  });

  describe.each(['FUDA_PICKUP_STALE_AFTER', 'FUDA_PICKUP_MIN_INTERVAL'])('%s', (name) => {
    it.each(['0s', '0m', '366d'])('refuses %s, naming the variable', (value) => {
      expect(() => loadConfig({ FUDA_DATABASE_URL: url, [name]: value })).toThrow(ConfigError);
      expect(() => loadConfig({ FUDA_DATABASE_URL: url, [name]: value })).toThrow(name);
    });

    it('accepts exactly 365d', () => {
      // Activity is kept at least as long as the stale threshold.
      const config = loadConfig({ FUDA_DATABASE_URL: url, FUDA_ACTIVITY_RETENTION: '365d', [name]: '365d' });
      const got = name === 'FUDA_PICKUP_STALE_AFTER' ? config.pickupStaleAfterMs : config.pickupMinIntervalMs;

      expect(got).toBe(365 * 86_400_000);
    });
  });

  it('refuses to start without a database connection', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
  });

  it.each([
    ['unparseable', 'postgres://fuda:pa/ss@db:5432/fuda'],
    ['fragment in the password', 'postgres://fuda:pass#x@db:5432/fuda'],
    ['not a url at all', 'the database'],
    ['the wrong scheme', 'mysql://fuda:fuda@db:3306/fuda'],
  ])('refuses a database url with %s', (_, value) => {
    expect(() => loadConfig({ FUDA_DATABASE_URL: value })).toThrow(ConfigError);
  });

  it('accepts a password whose special characters are percent-encoded', () => {
    const encoded = 'postgres://fuda:p%40ss%2Fword@db:5432/fuda';

    expect(loadConfig({ FUDA_DATABASE_URL: encoded }).databaseUrl).toBe(encoded);
  });

  it('cannot catch an unencoded @ in a password, and does not pretend to', () => {
    // This parses, silently, to host `ss` — not to `db`. Nothing here can tell
    // that apart from someone who meant host `ss`, so the defence is compose
    // taking FUDA_DATABASE_URL whole rather than assembling it from parts.
    // Recorded as a test so the limit is visible instead of assumed away.
    const mangled = 'postgres://fuda:p@ss/word@db:5432/fuda';

    expect(loadConfig({ FUDA_DATABASE_URL: mangled }).databaseUrl).toBe(mangled);
    expect(URL.parse(mangled)?.hostname).toBe('ss');
  });

  it('reports every problem at once, not just the first', () => {
    try {
      loadConfig({ FUDA_PORT: 'http', FUDA_BASE_URL: 'not a url' });
      expect.unreachable('a broken environment must not load');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const problems = (error as ConfigError).problems;
      expect(problems).toHaveLength(3);
      expect(problems.join('\n')).toContain('FUDA_DATABASE_URL');
      expect(problems.join('\n')).toContain('FUDA_PORT');
      expect(problems.join('\n')).toContain('FUDA_BASE_URL');
    }
  });

  it.each(['0', '65536', '-1', '80.5'])('rejects %s as a port', (port) => {
    expect(() => loadConfig({ FUDA_DATABASE_URL: url, FUDA_PORT: port })).toThrow(ConfigError);
  });

  it('rejects an empty person identity, since a sender is required', () => {
    expect(() => loadConfig({ FUDA_DATABASE_URL: url, FUDA_PERSON_IDENTITY: '' })).toThrow(ConfigError);
  });
});

describe('loadConfig pickup durations', () => {
  it('reads the two pickup durations independently', () => {
    const config = loadConfig({ FUDA_DATABASE_URL: url, FUDA_PICKUP_MIN_INTERVAL: '5m' });

    expect(config.pickupMinIntervalMs).toBe(300_000);
    expect(config.pickupStaleAfterMs).toBe(1_800_000);

    const other = loadConfig({ FUDA_DATABASE_URL: url, FUDA_PICKUP_STALE_AFTER: '1d' });

    expect(other.pickupMinIntervalMs).toBe(1_800_000);
    expect(other.pickupStaleAfterMs).toBe(86_400_000);
  });

  it('takes both written in other units', () => {
    const config = loadConfig({
      FUDA_DATABASE_URL: url,
      FUDA_PICKUP_MIN_INTERVAL: '90s',
      FUDA_PICKUP_STALE_AFTER: '2h',
    });

    expect(config.pickupMinIntervalMs).toBe(90_000);
    expect(config.pickupStaleAfterMs).toBe(7_200_000);
  });

  it.each([
    ['FUDA_PICKUP_MIN_INTERVAL', '30'],
    ['FUDA_PICKUP_MIN_INTERVAL', '1.5h'],
    ['FUDA_PICKUP_MIN_INTERVAL', ''],
    ['FUDA_PICKUP_MIN_INTERVAL', '5 m'],
    ['FUDA_PICKUP_STALE_AFTER', '30'],
    ['FUDA_PICKUP_STALE_AFTER', 'soon'],
    ['FUDA_PICKUP_STALE_AFTER', '-1m'],
    ['FUDA_PICKUP_STALE_AFTER', ''],
  ])('refuses %s=%j and names the variable', (name, bad) => {
    try {
      loadConfig({ FUDA_DATABASE_URL: url, [name]: bad });
      expect.unreachable(`${bad} must not load`);
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const problems = (error as ConfigError).problems;
      expect(problems).toHaveLength(1);
      expect(problems.join('\n')).toContain(name);
    }
  });
});

describe('loadConfig notifications', () => {
  const webhook = { FUDA_DATABASE_URL: url, FUDA_NOTIFY_TARGET: 'webhook' };

  it('needs a webhook url when the target is webhook, and says which variable', () => {
    try {
      loadConfig(webhook);
      expect.unreachable('a webhook with nowhere to post must not load');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).problems).toHaveLength(1);
      expect((error as ConfigError).problems.join('\n')).toContain('FUDA_NOTIFY_WEBHOOK_URL');
    }
  });

  it('treats an empty webhook url as missing', () => {
    expect(() => loadConfig({ ...webhook, FUDA_NOTIFY_WEBHOOK_URL: '' })).toThrow('FUDA_NOTIFY_WEBHOOK_URL');
  });

  it.each([
    'ftp://hooks.example.internal/x',
    'hooks.example.internal/x',
    'not a url',
    'file:///etc/passwd',
    'xhttp://a',
    'httpsx://a',
  ])('refuses %s as a webhook url, naming the variable', (value) => {
    expect(() => loadConfig({ ...webhook, FUDA_NOTIFY_WEBHOOK_URL: value })).toThrow(ConfigError);
    expect(() => loadConfig({ ...webhook, FUDA_NOTIFY_WEBHOOK_URL: value })).toThrow(
      'FUDA_NOTIFY_WEBHOOK_URL',
    );
  });

  it.each(['http://127.0.0.1:9000/hook', 'https://hooks.example.internal/fuda?token=x'])(
    'accepts %s as a webhook url',
    (value) => {
      const config = loadConfig({ ...webhook, FUDA_NOTIFY_WEBHOOK_URL: value });

      expect(config.notifyTarget).toBe('webhook');
      expect(config.notifyWebhookUrl).toBe(value);
    },
  );

  it('needs no webhook url when the target is none', () => {
    const config = loadConfig({ FUDA_DATABASE_URL: url, FUDA_NOTIFY_TARGET: 'none' });

    expect(config.notifyTarget).toBe('none');
    expect(config.notifyWebhookUrl).toBeNull();
  });

  it.each([
    ['FUDA_NOTIFY_TARGET', 'email'],
    ['FUDA_NOTIFY_TARGET', 'Webhook'],
    ['FUDA_NOTIFY_TARGET', ''],
    ['FUDA_NOTIFY_CONTENT', 'full'],
    ['FUDA_NOTIFY_CONTENT', 'Summary'],
    ['FUDA_NOTIFY_CONTENT', ''],
  ])('refuses %s=%j and names the variable', (name, bad) => {
    try {
      loadConfig({ FUDA_DATABASE_URL: url, [name]: bad });
      expect.unreachable(`${bad} must not load`);
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const problems = (error as ConfigError).problems;
      expect(problems).toHaveLength(1);
      expect(problems.join('\n')).toContain(name);
    }
  });

  it('takes the content setting each way', () => {
    expect(loadConfig({ FUDA_DATABASE_URL: url, FUDA_NOTIFY_CONTENT: 'count' }).notifyContent).toBe('count');
    expect(loadConfig({ FUDA_DATABASE_URL: url, FUDA_NOTIFY_CONTENT: 'summary' }).notifyContent).toBe(
      'summary',
    );
  });

  const durations = [
    ['FUDA_NOTIFY_BATCH_WINDOW', 'notifyBatchWindowMs', 86_400_000],
    ['FUDA_NOTIFY_REMINDER_AFTER', 'notifyReminderAfterMs', 365 * 86_400_000],
    ['FUDA_ACTIVITY_RETENTION', 'activityRetentionMs', 365 * 86_400_000],
  ] as const;

  describe.each(durations)('%s', (name, field, max) => {
    it.each(['0s', '0m', '366d', '30', '1.5h', '5 m', '-1m', 'soon', ''])(
      'refuses %j, naming the variable and nothing else',
      (value) => {
        try {
          loadConfig({ FUDA_DATABASE_URL: url, [name]: value });
          expect.unreachable(`${value} must not load`);
        } catch (error) {
          expect(error).toBeInstanceOf(ConfigError);
          const problems = (error as ConfigError).problems;
          expect(problems).toHaveLength(1);
          expect(problems.join('\n')).toContain(name);
        }
      },
    );

    it('accepts exactly 1s and exactly its own upper bound', () => {
      // Activity is kept at least as long as the stale threshold.
      const floor = name === 'FUDA_ACTIVITY_RETENTION' ? { FUDA_PICKUP_STALE_AFTER: '1s' } : {};

      expect(loadConfig({ FUDA_DATABASE_URL: url, ...floor, [name]: '1s' })[field]).toBe(1000);
      expect(loadConfig({ FUDA_DATABASE_URL: url, [name]: `${max / 1000}s` })[field]).toBe(max);
    });

    it('is read independently of the other two', () => {
      const others = durations.filter(([other]) => other !== name);
      const config = loadConfig({ FUDA_DATABASE_URL: url, [name]: '3h' });

      expect(config[field]).toBe(10_800_000);
      for (const [, otherField] of others) expect(config[otherField]).not.toBe(10_800_000);
    });
  });
});

describe('loadConfig notification limits', () => {
  const base = { FUDA_DATABASE_URL: url };

  const problemsOf = (env: Record<string, string>) => {
    try {
      loadConfig({ ...base, ...env });
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);

      return (error as ConfigError).problems;
    }

    return expect.unreachable('this configuration must not load');
  };

  it.each([{}, { FUDA_NOTIFY_TARGET: 'none' }])(
    'takes an empty webhook url as unset when the target is none or unset (%j)',
    (target) => {
      const config = loadConfig({ ...base, ...target, FUDA_NOTIFY_WEBHOOK_URL: '' });

      expect(config.notifyTarget).toBe('none');
      expect(config.notifyWebhookUrl).toBeNull();
    },
  );

  it('still needs the webhook url when the target is webhook and it is empty', () => {
    const problems = problemsOf({ FUDA_NOTIFY_TARGET: 'webhook', FUDA_NOTIFY_WEBHOOK_URL: '' });

    expect(problems).toHaveLength(1);
    expect(problems.join('\n')).toContain('FUDA_NOTIFY_WEBHOOK_URL');
  });

  it('accepts a batch window of exactly 24h', () => {
    expect(loadConfig({ ...base, FUDA_NOTIFY_BATCH_WINDOW: '24h' }).notifyBatchWindowMs).toBe(86_400_000);
  });

  it.each(['86401s', '1441m', '25h', '2d'])('refuses a batch window of %s, naming it', (value) => {
    const problems = problemsOf({ FUDA_NOTIFY_BATCH_WINDOW: value });

    expect(problems).toHaveLength(1);
    expect(problems.join('\n')).toContain('FUDA_NOTIFY_BATCH_WINDOW');
  });

  it('accepts a retention equal to the stale threshold', () => {
    const config = loadConfig({
      ...base,
      FUDA_PICKUP_STALE_AFTER: '2h',
      FUDA_ACTIVITY_RETENTION: '2h',
    });

    expect(config.activityRetentionMs).toBe(7_200_000);
  });

  it('accepts a retention longer than the stale threshold', () => {
    const config = loadConfig({
      ...base,
      FUDA_PICKUP_STALE_AFTER: '2h',
      FUDA_ACTIVITY_RETENTION: '121m',
    });

    expect(config.activityRetentionMs).toBe(7_260_000);
  });

  it('refuses a retention shorter than the stale threshold, naming the retention', () => {
    const problems = problemsOf({ FUDA_PICKUP_STALE_AFTER: '2h', FUDA_ACTIVITY_RETENTION: '119m' });

    expect(problems).toHaveLength(1);
    expect(problems.join('\n')).toContain('FUDA_ACTIVITY_RETENTION');
  });

  it('compares against the defaults when one side is not set', () => {
    // The default retention is 30d, the default stale threshold 30m.
    expect(problemsOf({ FUDA_PICKUP_STALE_AFTER: '31d' }).join('\n')).toContain('FUDA_ACTIVITY_RETENTION');
    expect(problemsOf({ FUDA_ACTIVITY_RETENTION: '29m' }).join('\n')).toContain('FUDA_ACTIVITY_RETENTION');
    expect(loadConfig({ ...base, FUDA_PICKUP_STALE_AFTER: '30d' }).pickupStaleAfterMs).toBe(2_592_000_000);
    expect(loadConfig({ ...base, FUDA_ACTIVITY_RETENTION: '30m' }).activityRetentionMs).toBe(1_800_000);
  });
});
