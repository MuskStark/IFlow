import { describe, it, expect } from 'vitest'

import { assertKioskTestHidden, KIOSK_TEST_HIDDEN_ENV } from '../src/kiosk/kiosk-test-guard'

/**
 * The E2E gate helper. It must stay dependency-free (the E2E specs import it directly) and
 * refuse anything but the exact `FENGYU_KIOSK_TEST_HIDDEN=1` value — a kiosk opened without
 * the hidden hook takes over the developer's screen.
 */
describe('assertKioskTestHidden', () => {
  it('accepts the exact hook value', () => {
    expect(() => assertKioskTestHidden({ [KIOSK_TEST_HIDDEN_ENV]: '1' })).not.toThrow()
    expect(() => assertKioskTestHidden({ FENGYU_DEV_BACKEND: 'x', FENGYU_KIOSK_TEST_HIDDEN: '1' })).not.toThrow()
  })

  it('refuses a missing, empty or wrong value with a message naming the env', () => {
    expect(() => assertKioskTestHidden({})).toThrow(KIOSK_TEST_HIDDEN_ENV)
    expect(() => assertKioskTestHidden({ FENGYU_KIOSK_TEST_HIDDEN: '' })).toThrow(KIOSK_TEST_HIDDEN_ENV)
    expect(() => assertKioskTestHidden({ FENGYU_KIOSK_TEST_HIDDEN: 'true' })).toThrow(KIOSK_TEST_HIDDEN_ENV)
    expect(() => assertKioskTestHidden({ FENGYU_KIOSK_TEST_HIDDEN: '0' })).toThrow(/take over the developer/)
  })
})
