<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import {
  FyPageHeader,
  FyPluginPage,
  FyPluginShell,
  FyProgress,
  useFengYuClient,
  useFengYuNotify,
} from '@infinia/plugin-ui'
import type { Environment } from '@infinia/plugin-sdk'
import { useFengYuEnvironment } from './env'
import { createPluginRpc } from './generated/fengyu-rpc'
import type { GetSettingsOutput, StatusOutput } from './generated/fengyu-rpc'
import {
  buildSavePayload,
  formFromSettings,
  memoryLevel,
  memoryPercent,
  reloadReasonKey,
  resolveBrowserMode,
  splitUptime,
  type KioskForm,
} from './kioskState'

// The host provides the client via provideFengYuClient() in main.ts. In a bare
// standalone preview (no host) the inject throws, so guard with a try/catch.
let client: ReturnType<typeof useFengYuClient> | undefined
let t: (key: string, ...args: (string | number)[]) => string = (key) => key
try {
  client = useFengYuClient()
  t = useFengYuEnvironment().t
} catch { client = undefined }

// Typed RPC client generated from manifest rpc.methods. null when there is no host.
const rpc = client ? createPluginRpc(client) : undefined

const { notify } = useFengYuNotify(client)

// Values of the browser select that do not map to a detected browser path.
const BROWSER_AUTO = 'auto'
const BROWSER_CUSTOM = '__custom__'

const STATUS_POLL_MS = 3_000

// --- platform (desktop app vs plain browser) ---------------------------------------------

// The kiosk window opens on the backend machine, so browser-mode users get a notice.
// Same mechanism as the Excel Splitter UI: read `platform` off the ready handshake.
const platform = ref<Environment['platform'] | null>(null)

// --- status card --------------------------------------------------------------------------

const status = shallowRef<StatusOutput | null>(null)
const statusError = ref<string | null>(null)
const actionError = ref<string | null>(null)
const starting = ref(false)
const stopping = ref(false)
const reloading = ref(false)
let pollTimer: ReturnType<typeof setInterval> | null = null
let refreshing = false

const running = computed(() => status.value?.running === true)
const configUrl = computed(() => status.value?.config?.url ?? '')

const stateText = computed(() => {
  const state = status.value?.state
  if (state === 'running') return t('wk.state.running')
  if (state === 'error') return t('wk.state.error')
  if (state === 'stopped') return t('wk.state.stopped')
  return t('wk.state.unknown')
})

const stateTone = computed(() => {
  const state = status.value?.state
  if (state === 'running') return 'success'
  if (state === 'error') return 'error'
  return undefined
})

const startDisabled = computed(() => running.value || configUrl.value.trim() === '')

const loginTone = computed(() => {
  const value = status.value?.loggedIn
  if (value === 'logged-in') return 'success'
  if (value === 'login-page') return 'warning'
  return undefined
})

const loginText = computed(() => {
  const value = status.value?.loggedIn
  if (value === 'logged-in') return t('wk.login.in')
  if (value === 'login-page') return t('wk.login.page')
  return t('wk.login.unknown')
})

const stuckOnLogin = computed(() => status.value?.loggedIn === 'login-page')

const heapLimitMb = computed(() => status.value?.config?.heapLimitMb ?? 0)

const memoryPct = computed(() => memoryPercent(status.value?.heapUsedMb ?? 0, heapLimitMb.value))

const memoryTone = computed(() => {
  const level = memoryLevel(status.value?.heapUsedMb ?? 0, heapLimitMb.value)
  if (level === 'error') return 'error'
  if (level === 'warning') return 'warning'
  return 'primary'
})

const memoryCaption = computed(() => {
  if (!status.value) return ''
  const caption = t('wk.memory.caption', `${status.value.heapUsedMb} MB`, `${heapLimitMb.value} MB`)
  const browserLimitMb = status.value.heapSizeLimitMb ?? 0
  return browserLimitMb > 0
    ? `${caption} · ${t('wk.memory.browserLimit', `${browserLimitMb} MB`)}`
    : caption
})

const uptimeText = computed(() => {
  const parts = splitUptime(status.value?.uptimeSeconds ?? 0)
  const segments: string[] = []
  if (parts.hours > 0) segments.push(`${parts.hours} ${t('wk.unit.h')}`)
  if (parts.hours > 0 || parts.minutes > 0) segments.push(`${parts.minutes} ${t('wk.unit.m')}`)
  segments.push(`${parts.seconds} ${t('wk.unit.s')}`)
  return segments.join(' ')
})

const lastReloadText = computed(() => {
  const at = status.value?.lastReloadAt
  if (!at) return t('wk.facts.never')
  const stamp = new Date(at)
  const when = Number.isNaN(stamp.getTime()) ? at : stamp.toLocaleString()
  const reasonKey = reloadReasonKey(status.value?.lastReloadReason)
  const reason = reasonKey ? t(reasonKey) : status.value?.lastReloadReason ?? ''
  return reason !== '' ? `${when} · ${reason}` : when
})

function errorMessage(err: unknown): string {
  if (err && typeof err === 'object') {
    const value = err as Record<string, unknown>
    if (typeof value.message === 'string' && value.message.trim()) return value.message
    if (typeof value.summary === 'string' && value.summary.trim()) return value.summary
  }
  return err instanceof Error && err.message ? err.message : String(err)
}

async function refresh(): Promise<void> {
  if (!rpc || refreshing) return
  refreshing = true
  try {
    status.value = await rpc.status({})
    statusError.value = null
  } catch (err) {
    statusError.value = errorMessage(err)
  } finally {
    refreshing = false
    syncPolling()
  }
}

/** Poll every 3 s only while the kiosk is running. */
function syncPolling(): void {
  const wanted = running.value && rpc !== undefined
  if (wanted && pollTimer === null) {
    pollTimer = setInterval(() => { void refresh() }, STATUS_POLL_MS)
  } else if (!wanted && pollTimer !== null) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

async function startKiosk(): Promise<void> {
  if (!rpc || starting.value) return
  starting.value = true
  actionError.value = null
  try {
    status.value = await rpc.start({})
    // A launch failure is a state (success=false + lastError), not an exception.
    if (!status.value.success && status.value.lastError) actionError.value = status.value.lastError
  } catch (err) {
    actionError.value = errorMessage(err)
  } finally {
    starting.value = false
    syncPolling()
  }
}

async function stopKiosk(): Promise<void> {
  if (!rpc || stopping.value) return
  stopping.value = true
  actionError.value = null
  try {
    status.value = await rpc.stop({})
  } catch (err) {
    actionError.value = errorMessage(err)
  } finally {
    stopping.value = false
    syncPolling()
  }
}

async function reloadNow(): Promise<void> {
  if (!rpc || reloading.value) return
  reloading.value = true
  actionError.value = null
  try {
    await rpc.reload({ reason: 'manual' })
    await refresh()
  } catch (err) {
    actionError.value = errorMessage(err)
  } finally {
    reloading.value = false
  }
}

// --- settings card ------------------------------------------------------------------------

const settings = shallowRef<GetSettingsOutput | null>(null)
const form = ref<KioskForm | null>(null)
const browserChoice = ref<string>(BROWSER_AUTO)
const detectedBrowsers = shallowRef<{ name: string; path: string }[]>([])
const loadingSettings = ref(false)
const loadError = ref<string | null>(null)
const saving = ref(false)
const saveError = ref<string | null>(null)

const browserItems = computed(() => [
  { title: t('wk.browser.auto'), value: BROWSER_AUTO },
  ...detectedBrowsers.value.map(browser => ({ title: browser.name, value: browser.path })),
  { title: t('wk.browser.custom'), value: BROWSER_CUSTOM },
])

const customPathShown = computed(() => browserChoice.value === BROWSER_CUSTOM)

const hasStoredPassword = computed(() => settings.value?.autoLogin?.hasPassword === true)

/** Picking a concrete browser (or auto) keeps the free-text path in sync for the payload. */
watch(browserChoice, (choice) => {
  if (!form.value || choice === BROWSER_CUSTOM) return
  form.value.browserPath = choice === BROWSER_AUTO ? '' : choice
})

function applyBrowserChoice(savedPath: string | null | undefined): void {
  const resolved = resolveBrowserMode(savedPath, detectedBrowsers.value.map(browser => browser.path))
  if (resolved.mode === 'saved' && resolved.matchedPath !== null) browserChoice.value = resolved.matchedPath
  else if (resolved.mode === 'custom') browserChoice.value = BROWSER_CUSTOM
  else browserChoice.value = BROWSER_AUTO
}

function applySettings(config: GetSettingsOutput): void {
  settings.value = config
  form.value = formFromSettings(config)
  applyBrowserChoice(config.browserPath)
}

async function loadSettings(): Promise<void> {
  if (!rpc) return
  loadingSettings.value = true
  loadError.value = null
  try {
    applySettings(await rpc.getSettings({}))
    // Detection failures degrade to auto + custom; the saved path still selects fine.
    const detected = await rpc.detectBrowsers({})
    if (detected.success) {
      detectedBrowsers.value = detected.browsers ?? []
      if (settings.value) applyBrowserChoice(settings.value.browserPath)
    }
  } catch (err) {
    loadError.value = errorMessage(err)
  } finally {
    loadingSettings.value = false
  }
}

async function saveSettings(): Promise<void> {
  if (!rpc || !form.value || saving.value) return
  saving.value = true
  saveError.value = null
  try {
    // The form stays untouched on error; on success it is re-seeded from the
    // returned config so the password field and clear checkbox reset.
    applySettings(await rpc.saveSettings(buildSavePayload(form.value, settings.value)))
    void notify(t('wk.notify.saved'), { tone: 'success' })
    void refresh()
  } catch (err) {
    saveError.value = errorMessage(err)
  } finally {
    saving.value = false
  }
}

// --- lifecycle -----------------------------------------------------------------------------

onMounted(() => {
  void refresh()
  void loadSettings()
  const host = client
  if (!host) return
  // `env` is annotated: the symlinked @infinia/plugin-ui resolves @infinia/plugin-sdk to
  // `any` when the toolchain packages have no node_modules, which would break inference.
  void host.ready()
    .then((env: Environment) => { platform.value = env.platform ?? 'web' })
    .catch(() => { /* standalone preview: no platform notice */ })
})

onBeforeUnmount(() => {
  if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null }
})
</script>

<template>
  <FyPluginShell :title="t('wk.cardTitle')">
    <FyPluginPage class="wk-page">
      <FyPageHeader :title="t('wk.cardTitle')" :description="t('wk.pageDescription')" />

      <v-alert
        v-if="platform === 'web'"
        type="warning"
        variant="tonal"
        density="compact"
        class="wk-alert"
      >{{ t('wk.platform.warning') }}</v-alert>

      <v-card variant="outlined" rounded="lg" class="wk-card">
        <v-card-text>
          <h2 class="fy-section-title">{{ t('wk.status.cardTitle') }}</h2>

          <FyProgress
            v-if="!status && !statusError && rpc"
            :label="t('wk.status.loading')"
            class="wk-progress"
          />
          <v-alert
            v-else-if="statusError"
            type="error"
            variant="tonal"
            density="compact"
            class="wk-alert"
          >{{ statusError }}</v-alert>

          <template v-else-if="status">
            <div class="wk-state-row">
              <v-chip :color="stateTone" size="small" variant="tonal">{{ stateText }}</v-chip>
              <span class="wk-summary">{{ status.summary }}</span>
            </div>

            <div class="wk-row">
              <span class="wk-row-label">{{ t('wk.page.label') }}</span>
              <div class="wk-row-body">
                <div v-if="status.title" class="wk-page-title">{{ status.title }}</div>
                <div v-if="status.url" class="wk-page-url">{{ status.url }}</div>
                <div v-if="!status.title && !status.url" class="wk-page-url">{{ t('wk.page.none') }}</div>
              </div>
            </div>

            <div class="wk-row">
              <span class="wk-row-label">{{ t('wk.login.label') }}</span>
              <div class="wk-row-body">
                <v-chip :color="loginTone" size="small" variant="tonal">{{ loginText }}</v-chip>
              </div>
            </div>
            <div v-if="stuckOnLogin" class="wk-caption wk-login-hint">{{ t('wk.login.hint') }}</div>

            <div class="wk-memory">
              <div class="wk-memory-head">
                <span class="wk-row-label">{{ t('wk.memory.title') }}</span>
                <span class="wk-memory-value">{{ memoryPct }}%</span>
              </div>
              <v-progress-linear
                :model-value="memoryPct"
                :color="memoryTone"
                height="8"
                rounded
              />
              <div class="wk-caption">{{ memoryCaption }}</div>
            </div>

            <div class="wk-facts">
              <div class="wk-fact">
                <span class="wk-row-label">{{ t('wk.facts.nodes') }}</span>
                <span class="wk-fact-value">{{ status.nodes }}</span>
              </div>
              <div class="wk-fact">
                <span class="wk-row-label">{{ t('wk.facts.uptime') }}</span>
                <span class="wk-fact-value">{{ uptimeText }}</span>
              </div>
              <div class="wk-fact">
                <span class="wk-row-label">{{ t('wk.facts.reloads') }}</span>
                <span class="wk-fact-value">{{ status.reloadCount }}</span>
              </div>
              <div class="wk-fact">
                <span class="wk-row-label">{{ t('wk.facts.lastReload') }}</span>
                <span class="wk-fact-value">{{ lastReloadText }}</span>
              </div>
            </div>

            <v-alert
              v-if="status.lastError"
              type="error"
              variant="tonal"
              density="compact"
              class="wk-alert wk-last-error"
            >{{ status.lastError }}</v-alert>

            <v-alert
              v-if="actionError"
              type="error"
              variant="tonal"
              density="compact"
              class="wk-alert"
            >{{ actionError }}</v-alert>

            <div class="fy-actions wk-actions">
              <v-btn
                variant="flat"
                color="primary"
                :loading="starting"
                :disabled="startDisabled"
                data-action="start-kiosk"
                @click="startKiosk"
              >{{ t('wk.action.start') }}</v-btn>
              <v-btn
                variant="outlined"
                :loading="stopping"
                :disabled="!running"
                data-action="stop-kiosk"
                @click="stopKiosk"
              >{{ t('wk.action.stop') }}</v-btn>
              <v-btn
                variant="outlined"
                :loading="reloading"
                :disabled="!running"
                data-action="reload-kiosk"
                @click="reloadNow"
              >{{ t('wk.action.reload') }}</v-btn>
            </div>
          </template>
        </v-card-text>
      </v-card>

      <v-card variant="outlined" rounded="lg" class="wk-card">
        <v-card-text>
          <h2 class="fy-section-title">{{ t('wk.settings.cardTitle') }}</h2>

          <v-alert
            v-if="loadError"
            type="error"
            variant="tonal"
            density="compact"
            class="wk-alert"
          >{{ loadError }}</v-alert>

          <template v-if="form">
            <div class="wk-form">
              <v-text-field
                v-model="form.url"
                :label="t('wk.field.url')"
                :hint="t('wk.field.urlHint')"
                persistent-hint
              />
              <v-select
                v-model="browserChoice"
                :items="browserItems"
                :label="t('wk.field.browser')"
              />
              <v-text-field
                v-if="customPathShown"
                v-model="form.browserPath"
                :label="t('wk.field.browserPath')"
              />
              <div class="wk-grid">
                <v-text-field
                  v-model.number="form.heapLimitMb"
                  type="number"
                  :label="t('wk.field.heapLimitMb')"
                />
                <v-text-field
                  v-model.number="form.nodeLimit"
                  type="number"
                  :label="t('wk.field.nodeLimit')"
                />
                <v-text-field
                  v-model.number="form.maxSessionMinutes"
                  type="number"
                  :label="t('wk.field.maxSessionMinutes')"
                />
                <v-text-field
                  v-model.number="form.checkIntervalSeconds"
                  type="number"
                  :label="t('wk.field.checkIntervalSeconds')"
                />
                <v-text-field
                  v-model.number="form.minReloadIntervalSeconds"
                  type="number"
                  :label="t('wk.field.minReloadIntervalSeconds')"
                />
              </div>
              <v-switch
                v-model="form.autoRelaunch"
                :label="t('wk.field.autoRelaunch')"
                density="compact"
                color="primary"
              />
              <v-textarea
                v-model="form.extraArgs"
                :label="t('wk.field.extraArgs')"
                :hint="t('wk.extraArgs.hint')"
                persistent-hint
                rows="2"
                auto-grow
              />

              <h3 class="wk-sub-title">{{ t('wk.login.sectionTitle') }}</h3>
              <v-switch
                v-model="form.autoLoginEnabled"
                :label="t('wk.login.enable')"
                density="compact"
                color="primary"
              />
              <v-text-field
                v-model="form.loginUsername"
                :label="t('wk.login.username')"
              />
              <v-text-field
                v-model="form.loginPassword"
                type="password"
                :label="t('wk.login.password')"
                :placeholder="hasStoredPassword ? t('wk.password.saved') : t('wk.password.none')"
                autocomplete="new-password"
              />
              <v-checkbox
                v-model="form.clearPassword"
                :label="t('wk.login.clearPassword')"
                density="compact"
              />

              <v-expansion-panels class="wk-advanced">
                <v-expansion-panel :title="t('wk.login.advanced')">
                  <v-expansion-panel-text>
                    <p class="wk-caption">{{ t('wk.login.selectorHint') }}</p>
                    <v-text-field
                      v-model="form.userSelector"
                      :label="t('wk.field.userSelector')"
                    />
                    <v-text-field
                      v-model="form.passwordSelector"
                      :label="t('wk.field.passwordSelector')"
                    />
                    <v-text-field
                      v-model="form.submitSelector"
                      :label="t('wk.field.submitSelector')"
                    />
                    <v-text-field
                      v-model="form.loginUrlPattern"
                      :label="t('wk.field.loginUrlPattern')"
                    />
                  </v-expansion-panel-text>
                </v-expansion-panel>
              </v-expansion-panels>

              <p class="wk-caption">{{ t('wk.login.note') }}</p>

              <v-alert
                v-if="running"
                type="info"
                variant="tonal"
                density="compact"
                class="wk-alert wk-running-hint"
              >{{ t('wk.settings.runningHint') }}</v-alert>

              <v-alert
                v-if="saveError"
                type="error"
                variant="tonal"
                density="compact"
                class="wk-alert"
              >{{ saveError }}</v-alert>

              <div class="fy-actions wk-actions">
                <v-btn
                  variant="flat"
                  color="primary"
                  :loading="saving"
                  data-action="save-settings"
                  @click="saveSettings"
                >{{ t('wk.action.save') }}</v-btn>
              </div>
            </div>
          </template>
        </v-card-text>
      </v-card>
    </FyPluginPage>
  </FyPluginShell>
</template>

<style scoped>
.wk-page {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.wk-card {
  width: 100%;
}

.wk-progress { margin-bottom: 12px; }

.wk-alert { margin-top: 12px; }

.wk-state-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-bottom: 14px;
}

.wk-summary {
  min-width: 0;
  color: rgb(var(--v-theme-secondary));
  font-size: 0.8125rem;
}

.wk-row {
  display: flex;
  gap: 12px;
  margin-top: 12px;
}

.wk-row-label {
  flex: 0 0 110px;
  color: rgb(var(--v-theme-secondary));
  font-size: 0.75rem;
}

.wk-row-body {
  flex: 1 1 auto;
  min-width: 0;
}

.wk-page-title {
  font-size: 0.875rem;
  font-weight: 560;
  overflow-wrap: anywhere;
}

.wk-page-url {
  color: rgb(var(--v-theme-secondary));
  font-size: 0.8125rem;
  word-break: break-all;
  overflow-wrap: anywhere;
}

.wk-login-hint { margin-top: 6px; }

.wk-memory { margin-top: 16px; }

.wk-memory-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 6px;
}

.wk-memory-value {
  font-size: 0.75rem;
  font-weight: 560;
}

.wk-caption {
  margin: 6px 0 0;
  color: rgb(var(--v-theme-secondary));
  font-size: 0.75rem;
}

.wk-facts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 12px 16px;
  margin-top: 16px;
}

.wk-fact {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.wk-fact-value {
  font-size: 0.875rem;
  font-weight: 560;
  overflow-wrap: anywhere;
}

.wk-last-error { margin-top: 14px; }

.wk-actions { margin-top: 18px; }

.wk-form {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 8px;
}

.wk-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 0 16px;
}

.wk-sub-title {
  margin: 18px 0 4px;
  font-size: 0.8125rem;
  font-weight: 620;
}

.wk-advanced { margin-top: 8px; }

.wk-running-hint { margin-top: 12px; }
</style>
