import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import mkcert from 'vite-plugin-mkcert'


// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), mkcert()],
  server: {
  host: '0.0.0.0', // bind to real LAN IP so other devices can access
    port: 5174,
    https: true,     // enable HTTPS with a locally trusted cert
    strictPort: true,
    proxy: {
      // Proxy websocket and http requests to the backend on same origin
      '/socket.io': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        ws: true
      },
      '/health': {
        target: 'http://localhost:3001',
        changeOrigin: true
      }
    }
  }
})
