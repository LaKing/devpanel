<script setup>
import { computed, ref, watch } from 'vue'
import ScrollList from '@/components/ScrollList.vue'
import StatusChips from '@/components/StatusChips.vue'
import { useRoute } from 'vue-router'
import { useDisplay, useTheme } from 'vuetify'

import ConnectionBadge from '@/components/ConnectionBadge.vue'
import SignInView from '@/views/SignInView.vue'
import { hasProxyLogin, isAuthenticated, signOut } from '@/auth'
import { connection } from '@/socket'
import { useProjects } from '@/projects'
import { loadIdentity, proxyUser } from '@/identity'

const display = useDisplay()
const theme = useTheme()
const route = useRoute()

// Open by default on a wide screen, closed on a phone.
const drawer = ref(!display.mobile.value)
const menuOpen = computed(() => display.mobile.value && drawer.value)
const menuToggle = ref(null)
const menuClose = ref(null)
const main = ref(null)

function focusMain () {
  main.value?.$el.focus({ preventScroll: true })
}

// On a phone the drawer covers the page and comes before its toggle in
// the tab order. Move focus inside and return it when the drawer closes.
watch(menuOpen, open => {
  if (open) menuClose.value?.$el.focus({ preventScroll: true })
  else if (display.mobile.value) menuToggle.value?.$el.focus({ preventScroll: true })
}, { flush: 'post' })

function onNavClick (event) {
  if (menuOpen.value && event.target.closest('a[href]') && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
    drawer.value = false
  }
}

watch(() => route.path, () => {
  if (!menuOpen.value) focusMain()
}, { flush: 'post' })

// The navigation lists every <projects-root>/*-project. Reloading re-scans that directory.
const { projects: navProjects, loading: projectsLoading, error: projectsError, reload: rescanProjects } = useProjects()

function issueLabel (count) {
  if (!count) return undefined
  return count === 1 ? '1 issue' : `${count} issues`
}

// /projects/:project and /projects/:project/:id are sibling routes, not nested,
// so RouterLink would not mark the project active while an issue of it is open.
// The route param is the honest test of "am I inside this project".
const activeProject = computed(() => route.params.project ?? null)

const isDark = computed(() => theme.current.value.dark)

const themeToggle = computed(() => ({
  icon: isDark.value ? '$themeDark' : '$themeLight',
  label: isDark.value ? 'Switch to light theme' : 'Switch to dark theme'
}))

function toggleTheme (event) {
  theme.setTransitionOrigin(event)
  const next = isDark.value ? 'light' : 'dark'
  theme.change(next)
  try { localStorage.setItem('devpanel.theme', next) } catch { /* per-visit theme */ }
}

const hostname = computed(() => connection.host?.hostname ?? '—')
// The install's own projects directory (home as ~), from /api/info's hello.
const rescanLabel = computed(() => `Re-scan ${connection.host?.directories?.projects ?? 'the projects directory'} for projects`)
// Seats on a host without the fence (macOS): unfenced under the install's
// opt-in, refused without it. Shown on every page while it holds.
const unfenced = computed(() => ['unfenced', 'refused'].includes(connection.host?.fence?.mode) ? connection.host.fence : null)

// /api/whoami sits behind the token, so it is asked once a token is accepted.
watch(isAuthenticated, (ok) => { if (ok) loadIdentity() }, { immediate: true })
</script>

<template>
  <v-app>
    <!-- Nothing behind this renders, and no request is made, without a token. -->
    <v-main v-if="!isAuthenticated" class="app-main">
      <SignInView />
    </v-main>

    <template v-else>
    <a class="skip-main" href="#main" @click.prevent="focusMain">Skip to content</a>
    <v-navigation-drawer
      id="navigation"
      aria-label="Main navigation"
      v-model="drawer"
      :temporary="display.mobile.value"
      :retain-focus="display.mobile.value"
      @keydown.esc.stop.prevent="drawer = false"
      @click="onNavClick"
      width="248"
      border="e"
      color="surface"
    >
      <ScrollList class="nav-list" label="Navigation">
        <div class="brand">
          <div class="brand__mark">
            <v-icon icon="$brand" size="20" />
          </div>
          <div class="brand__text">
            <div class="brand__name">devpanel</div>
            <div class="brand__sub text-truncate" :title="proxyUser || undefined">{{ proxyUser || 'Control panel' }}</div>
          </div>
          <v-btn v-if="display.mobile.value" ref="menuClose" size="small" variant="text"
                 icon="$close" aria-label="Close navigation" @click="drawer = false" />
        </div>

        <v-divider />

        <v-list nav role="group" aria-label="Workspace" tabindex="-1" class="pa-2 pb-0">
          <v-list-item
            tabindex="0"
            to="/"
            exact
            prepend-icon="$dashboard"
            title="Dashboard"
            rounded="md"
            color="primary"
          />
          <v-list-item tabindex="0" to="/supervisor" title="Supervisor" prepend-icon="$supervisor" rounded="md" color="primary" />
          <v-list-item tabindex="0" to="/models" title="Model availability" prepend-icon="$availability" rounded="md" color="primary" />
          <v-list-item tabindex="0" to="/playbooks" title="Playbooks" prepend-icon="$playbooks" rounded="md" color="primary" />
          <v-list-item tabindex="0" to="/verification" title="Full verification" prepend-icon="$verification" rounded="md" color="primary" />
        </v-list>

        <div class="nav-heading">
          <span class="nav-heading__label">Projects</span>
          <v-btn
            icon="$refresh"
            size="x-small"
            variant="text"
            density="comfortable"
            :loading="projectsLoading"
            :aria-label="rescanLabel"
            :title="rescanLabel"
            @click="rescanProjects"
          />
        </div>

        <p v-if="projectsError" class="nav-error" role="alert">{{ projectsError }}</p>
        <v-list nav role="group" aria-label="Projects" tabindex="-1" class="px-2 pb-2">
          <v-list-item
            tabindex="0"
            v-for="project in navProjects"
            :key="project.id"
            :to="`/projects/${project.id}`"
            :active="activeProject === project.id"
            :title="project.label"
            :aria-label="[project.label, issueLabel(project.issueCount)].filter(Boolean).join(', ')"
            prepend-icon="$folder"
            rounded="md"
            color="primary"
            :class="{ 'nav-quiet': !project.issueCount && activeProject !== project.id }"
          >
            <template v-if="project.issueCount" #append>
              <span class="nav-count" :title="issueLabel(project.issueCount)">{{ project.issueCount }}</span>
            </template>
          </v-list-item>

          <p v-if="!navProjects.length && !projectsLoading && !projectsError" class="nav-quiet pa-3">No projects found</p>
        </v-list>
      </ScrollList>

      <template #append>
        <v-divider />
        <div class="drawer-foot">
          <div class="drawer-foot__row">
            <v-icon icon="$server" size="14" />
            <span class="text-truncate">{{ hostname }}</span>
          </div>
          <div class="drawer-foot__row drawer-foot__row--muted">
            <span>{{ connection.version ? 'v' + connection.version : 'version unknown' }}</span>
          </div>
        </div>
      </template>
    </v-navigation-drawer>

    <v-app-bar :inert="menuOpen" flat border="b" height="60" color="surface">
      <v-app-bar-nav-icon
        ref="menuToggle"
        :aria-label="drawer ? 'Hide navigation' : 'Show navigation'"
        :aria-expanded="drawer" aria-controls="navigation"
        @click="drawer = !drawer"
      />

      <v-app-bar-title class="app-title">
        <template v-if="activeProject">
          <router-link :to="{ name: 'project-issues', params: { project: activeProject } }">{{ activeProject.replace(/-project$/, '') }}</router-link>
          <span v-if="$route.name === 'issue'" class="app-title__detail"> / Issue</span>
        </template>
        <template v-else>
          <v-icon icon="$server" size="16" class="mr-1" /> {{ hostname }}
        </template>
      </v-app-bar-title>

      <!-- The supervisor and the agents, at a glance; each chip opens the detail. -->
      <StatusChips v-if="isAuthenticated" class="app-status" />

      <div class="app-spacer" />

      <!-- Pages teleport their own actions in here, so the bar stays theirs to
           fill without App.vue knowing what any given page needs. -->
      <div id="appbar-actions" class="appbar-actions" />

      <ConnectionBadge class="ml-2 mr-2" />

      <v-btn
        :icon="themeToggle.icon"
        :aria-label="themeToggle.label"
        :title="themeToggle.label"
        variant="text"
        size="small"
        @click="toggleTheme"
      />

      <!-- A verified proxy login holds no token here to forget. -->
      <v-btn
        v-if="!hasProxyLogin"
        icon="$signOut"
        aria-label="Forget the token"
        title="Forget the token"
        variant="text"
        size="small"
        @click="signOut"
      />
    </v-app-bar>

    <v-main id="main" ref="main" tabindex="-1" :inert="menuOpen" class="app-main">
      <!-- The page is loaded from disk on every visit; the server is loaded once.
           When they diverge, a current page calls routes an older process has
           never heard of — so say so instead of letting it surface as a 404. -->
      <v-alert
        v-if="connection.source && connection.source.stale"
        type="warning"
        variant="tonal"
        density="compact"
        class="stale-server"
      >
        This panel's server is running code from before the last change, so newer
        actions will fail. Restart it to pick them up — the page itself is current.
      </v-alert>
      <v-alert
        v-if="unfenced"
        :type="unfenced.mode === 'unfenced' ? 'warning' : 'error'"
        variant="tonal"
        density="compact"
        class="stale-server unfenced-host"
      >
        <strong>{{ unfenced.mode === 'unfenced' ? 'Unfenced:' : 'Seats refused:' }}</strong> {{ unfenced.reason }}.
        <template v-if="unfenced.mode === 'unfenced'">Seats run as namespace 0, local checks and tooling commands unconfined; every run records it.</template>
      </v-alert>
      <!-- An issue page is bound to the issue it opened on: another issue mounts a new page, so no form,
           dialog or draft of the old one can be sent to the new one (IssueView currentIssue). -->
      <router-view v-slot="{ Component, route: shown }">
        <v-fade-transition mode="out-in">
          <component :is="Component" :key="shown.name === 'issue' ? `issue:${shown.params.project}/${shown.params.id}` : shown.name" />
        </v-fade-transition>
      </router-view>
    </v-main>
    </template>
  </v-app>
</template>

<style scoped>
.skip-main {
  position: fixed;
  inset: 8px auto auto 8px;
  z-index: 1100;
  padding: 10px 16px;
  border-radius: 8px;
  background: rgb(var(--v-theme-primary));
  color: rgb(var(--v-theme-on-primary));
}
.skip-main:not(:focus) { transform: translateY(calc(-100% - 12px)); }
#main:focus { outline: none; }
.nav-list { height: 100%; }

.brand {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 16px;
  height: 60px;
}

.brand__mark {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: 9px;
  background: rgb(var(--v-theme-primary));
  color: rgb(var(--v-theme-on-primary));
  flex: none;
}

.brand__name {
  font-size: 1.0625rem;
  font-weight: 700;
  letter-spacing: -0.01em;
  line-height: 1.2;
}

.brand__text { flex: 1; min-width: 0; }
.brand__sub {
  font-size: 0.75rem;
  color: rgb(var(--v-theme-muted));
  line-height: 1.3;
}

.app-title {
  font-size: 0.9375rem;
  font-weight: 600;
  margin-inline-start: 8px;
}

.app-title a { color: inherit; text-decoration: none; }
.app-title a:hover { color: rgb(var(--v-theme-primary)); text-decoration: underline; }
.app-title__detail { color: rgb(var(--v-theme-muted)); font-weight: 450; }
.drawer-foot {
  padding: 12px 16px;
  font-size: 0.75rem;
  color: rgb(var(--v-theme-muted));
  display: grid;
  gap: 4px;
}

.drawer-foot__row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.drawer-foot__row--muted { font-variant-numeric: tabular-nums; }

.app-main {
  background: rgb(var(--v-theme-background));
}

.nav-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px 2px 20px;
}

.nav-heading__label {
  font-size: 0.6875rem;
  font-weight: 600;
  letter-spacing: 0.07em;
  text-transform: uppercase;
  color: rgb(var(--v-theme-muted));
}

.nav-error { color: rgb(var(--v-theme-error)); font-size: .8125rem; padding: 8px 16px; overflow-wrap: anywhere; }
.nav-quiet { color: rgb(var(--v-theme-muted)); }
.nav-count {
  min-width: 1.5rem;
  padding: 2px 6px;
  margin-left: 4px;
  text-align: center;
  font-size: .75rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  background: rgb(var(--v-theme-surface-variant));
  border-radius: 6px;
}
:deep(.v-list-item__prepend > .v-icon ~ .v-list-item__spacer) { width: 12px; }
:deep(.v-list-item__prepend .v-icon) { font-size: 20px; opacity: .8; }
:deep(.v-list-item-title) { font-size: .875rem; white-space: normal; overflow-wrap: anywhere; }
:deep(.v-list-item:not(.v-list-item--active, .nav-quiet)) { color: rgb(var(--v-theme-on-surface)); }
:deep(.v-list-item--active .v-list-item-title) { font-weight: 650; }
:deep(.v-list-item) { border-radius: 9px; padding-inline: 12px; }

.appbar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

/* Title and spacer share the free space equally, which puts the status chips
   in the middle of the bar. The title still shortens before anything else. */
.app-title { flex: 1 1 0; min-width: 0; }
.app-status { flex: none; margin-inline: 12px; }
.app-spacer { flex: 1 1 0; }

/* On a narrow bar the title loses to the actions and ends up an ellipsis. The
   labels go instead — every one of these buttons still has its icon and title.
   Hiding the text is not enough on its own: a text button keeps its text
   padding, so it stays as wide as a word that is no longer there. */
@media (max-width: 640px) {
  :deep(.appbar-label) { display: none; }
  :deep(.appbar-actions .v-btn) { min-width: 40px; padding-inline: 8px; }
  :deep(.appbar-actions .v-btn .v-icon--start) { margin-inline-end: 0; }
}

/* Narrower still, the page name goes rather than being cut in half. Every route
   carries its own heading, so the bar is repeating something the page already
   says — and half a word is worse than not saying it twice. */
@media (max-width: 600px) {
  .app-title { display: none; }
  /* Room for 44px touch targets beside the chips on the narrowest phones. */
  .app-status { margin-inline: 0; }
  :deep(.v-toolbar__content) { padding-inline: 2px; }
}

.stale-server { margin: 12px 16px 0; }
</style>
