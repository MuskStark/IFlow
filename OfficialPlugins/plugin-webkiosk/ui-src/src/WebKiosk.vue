<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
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
  MAX_ENTER_STEPS,
  buildSavePayload,
  enterResultView,
  formFromSettings,
  loginStateKey,
  reloadReasonKey,
  uptimeClock,
  usageLevel,
  usagePercent,
  zoomPercent,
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

const STATUS_POLL_MS = 3_000

// --- platform (desktop app vs plain browser) ---------------------------------------------

// The kiosk window is owned by the iFlow desktop shell, so browser-mode users get a notice.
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
const restarting = computed(() => status.value?.state === 'restarting')
const configUrl = computed(() => status.value?.config?.url ?? '')

const stateText = computed(() => {
  const state = status.value?.state
  if (state === 'running') return t('wk.state.running')
  if (state === 'restarting') return t('wk.state.restarting')
  if (state === 'stopped') return t('wk.state.stopped')
  return t('wk.state.unknown')
})

const stateTone = computed(() => {
  const state = status.value?.state
  if (state === 'running') return 'success'
  if (state === 'restarting') return 'warning'
  return undefined
})

const startDisabled = computed(() => running.value || configUrl.value.trim() === '')

const loginTone = computed(() => {
  const value = status.value?.loggedIn
  if (value === 'yes') return 'success'
  if (value === 'no') return 'warning'
  return undefined
})

const loginText = computed(() => t(loginStateKey(status.value?.loggedIn)))

const notSignedIn = computed(() => status.value?.loggedIn === 'no')

const heapLimitMb = computed(() => status.value?.config?.heapLimitMb ?? 0)
const nodeLimit = computed(() => status.value?.config?.nodeLimit ?? 0)

const memoryPct = computed(() => usagePercent(status.value?.heapUsedMb ?? 0, heapLimitMb.value))

const memoryTone = computed(() => {
  const level = usageLevel(status.value?.heapUsedMb ?? 0, heapLimitMb.value)
  if (level === 'error') return 'error'
  if (level === 'warning') return 'warning'
  return 'primary'
})

const nodePct = computed(() => usagePercent(status.value?.nodes ?? 0, nodeLimit.value))

const nodeTone = computed(() => {
  const level = usageLevel(status.value?.nodes ?? 0, nodeLimit.value)
  if (level === 'error') return 'error'
  if (level === 'warning') return 'warning'
  return 'primary'
})

const memoryCaption = computed(() => {
  if (!status.value) return ''
  return t('wk.memory.caption', `${status.value.heapUsedMb} MB`, `${heapLimitMb.value} MB`)
})

const nodeCaption = computed(() => {
  if (!status.value) return ''
  return t('wk.nodes.caption', `${status.value.nodes}`, `${nodeLimit.value}`)
})

const lastReloadText = computed(() => {
  const reasonKey = reloadReasonKey(status.value?.lastReloadReason)
  if (!reasonKey) return t('wk.facts.never')
  return t(reasonKey)
})

// Epoch ms of the most recent reload (additive shell field); null = never.
const lastReloadAtText = computed(() => {
  const at = status.value?.lastReloadAt
  if (!at) return t('wk.facts.never')
  return new Date(at).toLocaleString()
})

const uptimeText = computed(() => uptimeClock(status.value?.uptimeSeconds))

/** true when the attached desktop build refused the plugin's page injections. */
const injectionDegraded = computed(() => status.value?.injectionSupported === false)

// Effective page zoom on the kiosk display (1 = 100 %), reported additively by the shell.
const zoomText = computed(() => `${zoomPercent(status.value?.zoomFactor)}%`)

// --- auto-enter steps -----------------------------------------------------------------------

const retryingSteps = ref(false)

const enterResult = computed(() => enterResultView(status.value?.lastEnterResult))

const enterResultTone = computed(() => {
  const result = status.value?.lastEnterResult
  if (result === 'done') return 'success'
  if (result === 'running') return 'info'
  if (result?.startsWith('failed')) return 'error'
  return undefined
})

const enterReasonText = computed(() => {
  const reason = status.value?.lastEnterReason
  return reason ? reason : ''
})

const steps = computed(() => form.value?.enterSteps ?? [])

function addStep(): void {
  if (!form.value || steps.value.length >= MAX_ENTER_STEPS) return
  form.value.enterSteps = [
    ...steps.value,
    { selector: '', waitMs: 500, required: false },
  ]
}

function removeStep(index: number): void {
  if (!form.value) return
  form.value.enterSteps = steps.value.filter((_, i) => i !== index)
}

function moveStep(index: number, delta: number): void {
  if (!form.value) return
  const target = index + delta
  if (target < 0 || target >= steps.value.length) return
  const next = [...steps.value]
  const [moved] = next.splice(index, 1)
  next.splice(target, 0, moved)
  form.value.enterSteps = next
}

async function retrySteps(): Promise<void> {
  if (!rpc || retryingSteps.value) return
  retryingSteps.value = true
  actionError.value = null
  try {
    await rpc.retryEnterSteps({})
    void notify(t('wk.enter.retried'), { tone: 'success' })
    await refresh()
  } catch (err) {
    actionError.value = errorMessage(err)
  } finally {
    retryingSteps.value = false
  }
}

/** The fixed shortcut list shown under the status card (same keys as the kiosk window). */
const shortcuts = computed(() => [
  { label: t('wk.shortcuts.zoomIn'), keys: t('wk.shortcuts.zoomInKeys') },
  { label: t('wk.shortcuts.zoomOut'), keys: t('wk.shortcuts.zoomOutKeys') },
  { label: t('wk.shortcuts.reset'), keys: t('wk.shortcuts.resetKeys') },
  { label: t('wk.shortcuts.monitor'), keys: t('wk.shortcuts.monitorKeys') },
  { label: t('wk.shortcuts.exit'), keys: t('wk.shortcuts.exitKeys') },
])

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
  }
}

/**
 * Poll every 3 s — but only while the panel is visible: a hidden tab (or a minimized
 * desktop window) must not keep the worker busy. Visibility changes restart the timer.
 */
function syncPolling(): void {
  const wanted = rpc !== undefined && typeof document !== 'undefined' && !document.hidden
  if (wanted && pollTimer === null) {
    pollTimer = setInterval(() => { void refresh() }, STATUS_POLL_MS)
  } else if (!wanted && pollTimer !== null) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

function handleVisibilityChange(): void {
  syncPolling()
  if (pollTimer !== null) void refresh()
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
    // Without the desktop app the start call fails as a typed, localized error.
    actionError.value = errorMessage(err)
  } finally {
    starting.value = false
    void refresh()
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
const loadingSettings = ref(false)
const loadError = ref<string | null>(null)
const saving = ref(false)
const saveError = ref<string | null>(null)

const hasStoredPassword = computed(() => settings.value?.autoLogin?.hasPassword === true)

function applySettings(config: GetSettingsOutput): void {
  settings.value = config
  form.value = formFromSettings(config)
}

async function loadSettings(): Promise<void> {
  if (!rpc) return
  loadingSettings.value = true
  loadError.value = null
  try {
    applySettings(await rpc.getSettings({}))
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

// --- lifecycle ----------------------------------------------------------------------------

onMounted(() => {
  void refresh()
  void loadSettings()
  syncPolling()
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange)
  }
  const host = client
  if (!host) return
  // `env` is annotated: the symlinked @infinia/plugin-ui resolves @infinia/plugin-sdk to
  // `any` when the toolchain packages have no node_modules, which would break inference.
  void host.ready()
    .then((env: Environment) => { platform.value = env.platform ?? 'web' })
    .catch(() => { /* standalone preview: no platform notice */ })
})

onBeforeUnmount(() => {
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleVisibilityChange)
  }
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

      <v-alert
        v-if="injectionDegraded"
        type="warning"
        variant="tonal"
        density="compact"
        class="wk-alert"
        data-block="degraded-notice"
      >{{ t('wk.enter.degraded') }}</v-alert>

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
            <div v-if="notSignedIn" class="wk-caption wk-login-hint">{{ t('wk.login.hint') }}</div>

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

            <div class="wk-memory">
              <div class="wk-memory-head">
                <span class="wk-row-label">{{ t('wk.facts.nodes') }}</span>
                <span class="wk-memory-value">{{ nodePct }}%</span>
              </div>
              <v-progress-linear
                :model-value="nodePct"
                :color="nodeTone"
                height="8"
                rounded
              />
              <div class="wk-caption">{{ nodeCaption }}</div>
            </div>

            <div class="wk-facts">
              <div class="wk-fact">
                <span class="wk-row-label">{{ t('wk.facts.reloads') }}</span>
                <span class="wk-fact-value">{{ status.reloadCount }}</span>
              </div>
              <div class="wk-fact">
                <span class="wk-row-label">{{ t('wk.facts.lastReload') }}</span>
                <span class="wk-fact-value">{{ lastReloadText }}</span>
              </div>
              <div class="wk-fact">
                <span class="wk-row-label">{{ t('wk.facts.lastReloadAt') }}</span>
                <span class="wk-fact-value">{{ lastReloadAtText }}</span>
              </div>
              <div class="wk-fact">
                <span class="wk-row-label">{{ t('wk.facts.uptime') }}</span>
                <span class="wk-fact-value">{{ uptimeText }}</span>
              </div>
              <div class="wk-fact" data-fact="zoom">
                <span class="wk-row-label">{{ t('wk.facts.zoom') }}</span>
                <span class="wk-fact-value">{{ zoomText }}</span>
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
                :disabled="!running && !restarting"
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

      <v-card variant="outlined" rounded="lg" class="wk-card" data-block="enter-steps">
        <v-card-text>
          <h2 class="fy-section-title">{{ t('wk.enter.cardTitle') }}</h2>
          <p class="wk-caption">{{ t('wk.enter.description') }}</p>

          <template v-if="form">
            <v-switch
              v-model="form.enterStepsEnabled"
              :label="t('wk.enter.enable')"
              density="compact"
              color="primary"
              class="wk-enter-switch"
            />

            <div class="wk-result-row" data-block="enter-result">
              <span class="wk-row-label">{{ t('wk.enter.result') }}</span>
              <v-chip :color="enterResultTone" size="small" variant="tonal">
                {{ t(enterResult.key, ...(enterResult.arg !== undefined ? [enterResult.arg] : [])) }}
              </v-chip>
              <span v-if="enterReasonText" class="wk-caption wk-enter-reason">{{ enterReasonText }}</span>
            </div>

            <h3 class="wk-sub-title">{{ t('wk.enter.stepsTitle') }}</h3>
            <p class="wk-caption">{{ t('wk.enter.selectorHint') }} {{ t('wk.enter.maxSteps', `${MAX_ENTER_STEPS}`) }}</p>

            <div
              v-for="(step, index) in steps"
              :key="index"
              class="wk-step-row"
              :data-step="index"
            >
              <span class="wk-step-index">{{ index + 1 }}</span>
              <v-text-field
                v-model="step.selector"
                :label="t('wk.enter.stepSelector')"
                density="compact"
                hide-details
                class="wk-step-selector"
              />
              <v-text-field
                v-model.number="step.waitMs"
                type="number"
                :label="t('wk.enter.stepWait')"
                density="compact"
                hide-details
                class="wk-step-wait"
              />
              <v-checkbox
                v-model="step.required"
                :label="t('wk.enter.stepRequired')"
                density="compact"
                hide-details
                class="wk-step-required"
              />
              <div class="wk-step-actions">
                <v-btn
                  size="x-small"
                  variant="text"
                  :disabled="index === 0"
                  :aria-label="t('wk.enter.moveUp')"
                  @click="moveStep(index, -1)"
                >↑</v-btn>
                <v-btn
                  size="x-small"
                  variant="text"
                  :disabled="index === steps.length - 1"
                  :aria-label="t('wk.enter.moveDown')"
                  @click="moveStep(index, 1)"
                >↓</v-btn>
                <v-btn
                  size="x-small"
                  variant="text"
                  color="error"
                  :aria-label="t('wk.enter.remove')"
                  @click="removeStep(index)"
                >✕</v-btn>
              </div>
            </div>

            <div class="fy-actions wk-actions">
              <v-btn
                variant="outlined"
                size="small"
                :disabled="steps.length >= MAX_ENTER_STEPS"
                data-action="add-step"
                @click="addStep"
              >{{ t('wk.enter.addStep') }}</v-btn>
            </div>

            <v-text-field
              v-model="form.enterDoneUrlPattern"
              :label="t('wk.enter.donePattern')"
              :hint="t('wk.enter.donePatternHint')"
              persistent-hint
              class="wk-enter-done"
            />

            <v-alert
              type="info"
              variant="tonal"
              density="compact"
              class="wk-alert wk-running-hint"
            >{{ t('wk.enter.liveHint') }}</v-alert>
          </template>

          <div class="fy-actions wk-actions">
            <v-btn
              variant="outlined"
              :loading="retryingSteps"
              :disabled="!running"
              data-action="retry-steps"
              @click="retrySteps"
            >{{ t('wk.enter.retry') }}</v-btn>
          </div>
        </v-card-text>
      </v-card>

      <v-card variant="outlined" rounded="lg" class="wk-card">
        <v-card-text>
          <h2 class="fy-section-title">{{ t('wk.shortcuts.cardTitle') }}</h2>
          <div class="wk-shortcuts" data-block="shortcuts">
            <div v-for="entry in shortcuts" :key="entry.label" class="wk-shortcut">
              <span class="wk-shortcut-label">{{ entry.label }}</span>
              <code class="wk-shortcut-keys">{{ entry.keys }}</code>
            </div>
          </div>
          <p class="wk-caption">{{ t('wk.shortcuts.note') }}</p>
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

.wk-shortcuts {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 8px;
}

.wk-shortcut {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}

.wk-shortcut-label {
  min-width: 0;
  font-size: 0.8125rem;
  overflow-wrap: anywhere;
}

.wk-shortcut-keys {
  flex: 0 0 auto;
  color: rgb(var(--v-theme-primary));
  font-family: ui-monospace, monospace;
  font-size: 0.75rem;
  white-space: nowrap;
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

.wk-enter-switch { margin-top: 4px; }

.wk-result-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 10px;
  min-width: 0;
}

.wk-enter-reason {
  margin: 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wk-step-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}

.wk-step-index {
  flex: 0 0 auto;
  width: 20px;
  text-align: right;
  color: rgb(var(--v-theme-secondary));
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
}

.wk-step-selector { flex: 1 1 auto; min-width: 0; }

.wk-step-wait { flex: 0 0 110px; }

.wk-step-required { flex: 0 0 auto; }

.wk-step-actions {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 0;
}

.wk-enter-done { margin-top: 10px; }
</style>
