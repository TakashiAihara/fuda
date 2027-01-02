import { describe, expect, it } from 'vitest';
import { createApp } from './app.ts';
import { createChanges } from './events.ts';
import type { ActivityRepository } from './repository/activity.ts';
import type { AnsweringRepository } from './repository/answering.ts';
import type { ImportRepository } from './repository/imports.ts';
import type { ItemRepository } from './repository/items.ts';
import type { MessageRepository } from './repository/messages.ts';
import type { NodeRepository } from './repository/nodes.ts';
import type { PickupRepository } from './repository/pickup.ts';
import type { SenderRepository } from './repository/senders.ts';
import type { SuggestionRepository } from './repository/suggestions.ts';
import { accessFor } from './test-support/access.ts';

// /health does not touch storage, so this stands in for it without pretending
// to be one.
const noRepository = {} as ItemRepository;
const noAnswering = {} as AnsweringRepository;
const noActivity = {} as ActivityRepository;
const noPickup = {} as PickupRepository;
const noNodes = {} as NodeRepository;
const noImports = {} as ImportRepository;
const noMessages = {} as MessageRepository;
const noSenders = {} as SenderRepository;
const noSuggestions = {} as SuggestionRepository;

describe('GET /health', () => {
  it('is ok while the database answers', async () => {
    const app = createApp({
      access: accessFor(),
      probeDatabase: async () => true,
      repository: noRepository,
      answering: noAnswering,
      activity: noActivity,
      pickup: noPickup,
      nodes: noNodes,
      suggestions: noSuggestions,
      imports: noImports,
      messages: noMessages,
      senders: noSenders,
      pickupMinIntervalMs: 1_800_000,
      changes: createChanges(),
      personIdentity: 'person',
    });

    const response = await app.request('/health');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok', database: 'ok' });
  });

  it('is not ok when the database does not answer', async () => {
    const app = createApp({
      access: accessFor(),
      probeDatabase: async () => false,
      repository: noRepository,
      answering: noAnswering,
      activity: noActivity,
      pickup: noPickup,
      nodes: noNodes,
      suggestions: noSuggestions,
      imports: noImports,
      messages: noMessages,
      senders: noSenders,
      pickupMinIntervalMs: 1_800_000,
      changes: createChanges(),
      personIdentity: 'person',
    });

    const response = await app.request('/health');

    // 503 rather than 200: compose gates on this, and a check that passes while
    // the thing it fronts is unreachable is worse than no check.
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: 'degraded',
      database: 'unreachable',
    });
  });

  it('GET /api/me says who the person is, rather than leaving the screen to guess', async () => {
    // The screen's default view filters on it, and a guessed name would match
    // nothing and read as an empty list rather than as a wrong one.
    const app = createApp({
      access: accessFor(),
      probeDatabase: async () => true,
      repository: noRepository,
      answering: noAnswering,
      activity: noActivity,
      pickup: noPickup,
      nodes: noNodes,
      suggestions: noSuggestions,
      imports: noImports,
      messages: noMessages,
      senders: noSenders,
      pickupMinIntervalMs: 1_800_000,
      changes: createChanges(),
      personIdentity: 'takashi',
    });

    const response = await app.request('/api/me');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ identity: 'takashi' });
  });

  it('asks the database on every request rather than caching the answer', async () => {
    let asked = 0;
    const app = createApp({
      access: accessFor(),
      probeDatabase: async () => {
        asked += 1;
        return true;
      },
      repository: noRepository,
      answering: noAnswering,
      activity: noActivity,
      pickup: noPickup,
      nodes: noNodes,
      suggestions: noSuggestions,
      imports: noImports,
      messages: noMessages,
      senders: noSenders,
      pickupMinIntervalMs: 1_800_000,
      changes: createChanges(),
      personIdentity: 'person',
    });

    await app.request('/health');
    await app.request('/health');

    expect(asked).toBe(2);
  });
});

describe('the dependencies createApp is given', () => {
  it('require the activity repository, so an app cannot be wired without the route', () => {
    const withoutActivity = {
      access: accessFor(),
      probeDatabase: async () => true,
      repository: noRepository,
      answering: noAnswering,
      changes: createChanges(),
      personIdentity: 'person',
    };

    // Type-level only: typecheck fails here once `activity` is optional again.
    // @ts-expect-error activity is missing
    const app = createApp(withoutActivity);

    expect(typeof app.request).toBe('function');
  });
});
