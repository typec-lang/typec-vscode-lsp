/*
 * For a detailed explanation regarding each configuration property and type check, visit:
 * https://vitest.dev/config/
 */
import { defineConfig } from 'vitest/config';
import { resolve } from 'path';
import { fileURLToPath } from 'url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
    resolve: {
        // Redirect the package's own name to its TypeScript source so that
        // vitest transforms source files directly and picks up edits without
        // a manual rebuild step.
        alias: {
            'type-c-language': resolve(__dirname, 'src/index.ts')
        }
    },
    test: {
        deps: {
            interopDefault: true
        },
        include: ['**/*.test.ts'],
        // Gives the worker's event loop one turn after each test: see test/yield-setup.ts.
        setupFiles: ['./test/yield-setup.ts'],
        // Skip nested git worktrees and node_modules — these were causing
        // duplicate test discovery (~22s prepare overhead) and confusing
        // test counts when worktree dirs were present.
        exclude: ['**/node_modules/**', '**/.claude/worktrees/**', '**/zz-probe.scratch.test.ts'],
        // tc-inline-tests.test.ts runs ~128s on the reference machine
        // (421 inline-annotation cases). The thread pool's worker→main
        // RPC heartbeat racks up under that load, surfacing as
        // `vitest-worker]: Timeout calling "onTaskUpdate"`. Switching to
        // forks pool (longer-lived IPC) + bumped timeouts eliminates it.
        pool: 'forks',
        testTimeout: 240000,
        teardownTimeout: 60000
    }
});
