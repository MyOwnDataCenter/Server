import {defineConfig} from 'vite'

// Tauri serves the built files itself; in development it loads this dev server.
export default defineConfig({
	clearScreen: false,
	server: {port: 1420, strictPort: true},
	build: {target: 'es2021', outDir: 'dist', emptyOutDir: true},
})
