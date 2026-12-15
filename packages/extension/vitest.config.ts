import { defineConfig } from 'vitest/config';
import { resolve } from 'path';
import { fileURLToPath } from 'url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
    resolve: {
        alias: {
            'type-c-language': resolve(__dirname, '../language/src/index.ts')
        }
    },
    test: {
        deps: {
            interopDefault: true
        },
        include: ['test/**/*.test.ts'],
        exclude: ['**/node_modules/**', '**/.claude/worktrees/**'],
        testTimeout: 30000
    }
});
