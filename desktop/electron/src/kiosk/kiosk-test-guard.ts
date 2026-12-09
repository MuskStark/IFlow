/**
 * Repo-wide gate for every kiosk-related E2E spec. The `kiosk_open` `hidden: true` test hook
 * is accepted ONLY when the Electron MAIN process env is `FENGYU_KIOSK_TEST_HIDDEN=1` (see
 * kiosk-ipc.ts). A kiosk opened WITHOUT that hook is a real fullscreen, always-on-top
 * wall-screen window — it takes over the developer's screen. Every kiosk E2E spec must call
 * {@link assertKioskTestHidden} before creating anything: once with the env object it is
 * about to hand to `electron.launch`, and again after the launch with the MAIN process's own
 * env (read back via `app.evaluate`), so a spec can never proceed on a main process that
 * would open a visible kiosk.
 */

/** The MAIN-process env that unlocks the hidden-window test hook. */
export const KIOSK_TEST_HIDDEN_ENV = 'FENGYU_KIOSK_TEST_HIDDEN'

/**
 * Refuse to continue unless `mainEnv` carries `FENGYU_KIOSK_TEST_HIDDEN=1`. Pass the env
 * object given to `electron.launch` before launching, and `{ [KIOSK_TEST_HIDDEN_ENV]:
 * await app.evaluate((name) => process.env[name], KIOSK_TEST_HIDDEN_ENV) }` after the launch
 * to confirm the variable really reached the MAIN process. Throws loudly on any other value.
 */
export function assertKioskTestHidden(mainEnv: Record<string, string | undefined>): void {
  if (mainEnv[KIOSK_TEST_HIDDEN_ENV] !== '1') {
    throw new Error(
      `kiosk E2E refuses to run: ${KIOSK_TEST_HIDDEN_ENV}=1 must be set in the Electron MAIN process. `
        + 'A kiosk opened without the hidden test hook is a real fullscreen, always-on-top window '
        + 'and would take over the developer\'s screen.',
    )
  }
}
