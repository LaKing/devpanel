// Vite retains its dependency graph. Release that memory as soon as the
// build finishes, before the next suite starts forking Git and other tools.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const GUI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const [kind, outDir] = process.argv.slice(2)
if (!process.send || !['chromium', 'jsdom'].includes(kind) || !path.basename(outDir).startsWith('devpanel-appbuild-')) {
  throw Error('Use buildApp() to compile a test client')
}

if (kind === 'chromium') {
  // The actual production configuration and module graph, in a fresh directory.
  await build({ root: GUI, logLevel: 'error', build: { outDir, emptyOutDir: false } })
} else {
  // jsdom executes a classic script. Use the same sources in an IIFE.
  const { default: vue } = await import('@vitejs/plugin-vue')
  const { default: vuetify } = await import('vite-plugin-vuetify')

  await build({
    root: GUI,
    configFile: false,
    logLevel: 'error',
    plugins: [vue(), vuetify({ autoImport: true })],
    resolve: { alias: { '@': path.join(GUI, 'src') } },
    // A library build does not substitute these the way an app build does, and
    // the page has no `process` to fall back on. `process.env` -> {} is exactly
    // what the shipping app build emits.
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
      'process.env': '{}',
      __VUE_OPTIONS_API__: 'true',
      __VUE_PROD_DEVTOOLS__: 'false',
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false'
    },
    build: {
      outDir,
      emptyOutDir: false,
      minify: false,
      cssCodeSplit: false,
      // A library build so the output is one self-contained script with no
      // module syntax and no separate chunks to load.
      lib: {
        entry: path.join(GUI, 'src', 'main.js'),
        formats: ['iife'],
        name: 'DevpanelApp',
        fileName: () => 'app.js'
      }
    }
  })
}
process.send({ built: kind })
