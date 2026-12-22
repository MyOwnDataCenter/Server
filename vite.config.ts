import {defineConfig} from 'vite'
import react from '@vitejs/plugin-react'
import {cpSync, readFileSync, realpathSync} from 'node:fs'

import {apiProxy} from './vite.api-proxy.mjs'

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))

const pdfjsAssets = {
	name: 'pdfjs-assets',
	writeBundle() {
		for (const dir of ['cmaps', 'standard_fonts', 'wasm'])
			cpSync(`node_modules/pdfjs-dist/${dir}`, `dist/pdfjs/${dir}`, {recursive: true})
	},
}

export default defineConfig({
	root: 'web',
	plugins: [react(), pdfjsAssets],
	define: {__TOUCH_BUILD__: JSON.stringify(pkg.version)},
	build: {outDir: '../dist', emptyOutDir: true, sourcemap: false},
	server: {
		port: 5173,
		proxy: {'/api': apiProxy},
		fs: {allow: [realpathSync('.'), realpathSync('node_modules')]},
	},
})
