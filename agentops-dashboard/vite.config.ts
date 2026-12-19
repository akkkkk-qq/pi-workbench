import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
// @ts-expect-error local ESM server plugin
import { createAgentOpsMiddleware } from './server/api.mjs'

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'agentops-local-api',
      configureServer(server) {
        server.middlewares.use(createAgentOpsMiddleware())
      },
      configurePreviewServer(server) {
        server.middlewares.use(createAgentOpsMiddleware())
      },
    },
  ],
  build: {
    target: 'esnext',
    minify: false,
    sourcemap: false,
  },
})
