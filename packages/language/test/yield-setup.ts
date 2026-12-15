import { afterEach } from 'vitest';

/**
 * A test worker answers its parent only when its event loop turns. Tests that await nothing but
 * resolved promises never let it turn, so after each test the worker gives the loop one turn.
 */
afterEach(() => new Promise<void>(resolve => setImmediate(resolve)));
