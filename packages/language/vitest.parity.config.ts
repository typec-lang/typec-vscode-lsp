import { defineConfig } from 'vitest/config';
import standard from './vitest.config.js';

export default defineConfig({
    ...standard,
    test: {
        ...standard.test,
        include: ['test/corpus-parity.run.ts'],
        exclude: ['**/node_modules/**', '**/.claude/worktrees/**'],
        testTimeout: 1800000
    }
});
