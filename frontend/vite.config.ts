import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // Forward API calls to the Node backend (`npm start` in the project root).
    proxy: {
      '/api': 'http://127.0.0.1:3000',
    },
  },
})
