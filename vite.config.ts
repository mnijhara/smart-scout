import path from 'path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
    const env = loadEnv(mode, '.', '');
    return {
      server: {
        port: 3000,
        host: '0.0.0.0',
      },
      plugins: [react()],
      define: {
        // Only an explicitly public browser key may be embedded in the Vite bundle.
        // Never map server-only GEMINI_API_KEY into client code.
        'process.env.API_KEY': JSON.stringify(env.VITE_GEMINI_API_KEY || ''),
        'process.env.GEMINI_API_KEY': JSON.stringify(env.VITE_GEMINI_API_KEY || '')
      },
      resolve: {
        alias: {
          '@': path.resolve(__dirname, '.'),
        }
      },
      build: {
        chunkSizeWarningLimit: 1200,
        rollupOptions: {
          output: {
            manualChunks(id) {
              if (id.includes('node_modules')) {
                // Only pin the framework/icons every route shares. Heavy
                // route-only libraries (Firebase, GenAI, jsPDF, document
                // parsers) must follow the lazy route chunks: pinning them
                // to named vendor chunks let Rollup place shared helpers in
                // those chunks, which dragged e.g. the 624 kB PDF-export
                // chunk into the landing page's modulepreload list.
                // Note: 'lucide-react' contains 'react', so check it first
                // and match React packages by path segment.
                if (id.includes('/lucide-react/')) {
                  return 'vendor-icons';
                }
                if (
                  id.includes('/react/') ||
                  id.includes('/react-dom/') ||
                  id.includes('/scheduler/')
                ) {
                  return 'vendor-react';
                }
              }
            }
          }
        }
      }
    };
});
