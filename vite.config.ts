import { defineConfig } from 'vite';
import { voidApi } from './server/api.ts';

export default defineConfig({
  plugins: [voidApi()],
  server: {
    // Local only: the /api routes spend the owner's Anthropic key.
    host: '127.0.0.1',
    open: !process.env.VOID_NO_OPEN,
    // Worlds, saves and settings are data, not source; writing them must not reload the page.
    watch: { ignored: ['**/worlds/**', '**/saves/**', '**/void.settings.json', '**/.void-vr/**', '**/tools/**'] },
  },
});
