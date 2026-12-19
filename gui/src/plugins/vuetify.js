import 'vuetify/styles'

import { createVuetify } from 'vuetify'
import { aliases, mdi } from 'vuetify/iconsets/mdi-svg'

import { appIcons } from './icons'

/*
 * Both themes are chosen, not flipped. Each is a set of steps picked for its own
 * surface: the dark palette is the same hues re-stepped for a dark background,
 * so contrast holds in both directions.
 */
function palette (dark, { ink, secondary, muted, line, surface, bright, background, tint, primary, success, warning, error }) {
  return {
    dark,
    colors: {
      background, surface, primary, secondary, success, warning, error,
      info: primary,
      'surface-bright': bright,
      'surface-variant': tint,
      'on-surface-variant': secondary,
      'on-primary': dark ? '#061124' : '#ffffff',
      'on-secondary': dark ? '#091220' : '#ffffff',
      'on-background': ink,
      'on-surface': ink
    },
    variables: {
      'border-color': ink,
      'border-opacity': dark ? .2 : .16,
      'theme-muted': muted,
      'theme-secondary-ink': secondary,
      'theme-hairline': line,
      'high-emphasis-opacity': 1,
      'medium-emphasis-opacity': .8
    }
  }
}

const light = palette(false, {
  ink: '#0c1626', secondary: '#2b3c54', muted: '#475973', line: '#c4d0e0',
  background: '#e6ecf4', surface: '#f8fafc', bright: '#ffffff', tint: '#dce5f0',
  primary: '#16499c', success: '#045c45', warning: '#853f05', error: '#a81b39'
})
const dark = palette(true, {
  ink: '#f4f7fc', secondary: '#c4d1e2', muted: '#8c9fb8', line: '#2b394f',
  background: '#090d14', surface: '#101622', bright: '#192334', tint: '#162030',
  primary: '#5b9dff', success: '#34d399', warning: '#fbbf24', error: '#fb7185'
})

function preferredTheme () {
  try {
    const saved = localStorage.getItem('devpanel.theme')
    if (saved === 'dark' || saved === 'light') return saved
  } catch { /* storage disabled */ }
  return 'system'
}

export default createVuetify({
  theme: {
    // 'system' follows the OS until the user picks a side with the toggle.
    defaultTheme: preferredTheme(),
    themes: { light, dark }
  },
  icons: {
    defaultSet: 'mdi',
    // Vuetify's own internal icons, plus this app's named icons.
    aliases: { ...aliases, ...appIcons },
    sets: { mdi }
  },
  defaults: {
    VCard: { rounded: 'lg' },
    VBtn: { rounded: 'md' },
    VTextField: { variant: 'outlined', density: 'comfortable' },
    VList: { density: 'comfortable' }
  }
})
