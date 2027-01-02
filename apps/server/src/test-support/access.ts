import { type AccessOptions, createAccess } from '../access.ts';

/** A fuda open to whoever reaches it, at the address `app.request` asks by. */
export const accessFor = (options: Partial<AccessOptions> = {}) =>
  createAccess({
    baseUrl: 'http://localhost',
    port: 8787,
    allowedHosts: [],
    token: null,
    addressOf: () => '192.0.2.1',
    ...options,
  });
