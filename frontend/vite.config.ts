import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// In Docker Compose the backend is another container; on the host it listens on loopback.
const apiTarget = process.env.API_PROXY_TARGET || 'http://127.0.0.1:3000'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // Forward API calls to the Node backend (`npm start` in the project root). `vite preview` uses it too.
    proxy: {
      '/api': apiTarget,
    },
  },
})
