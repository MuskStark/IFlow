import { describe, expect, it, vi } from 'vitest'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('./sdk', () => ({
  rpc: { email_fonts_list: (input: unknown) => invoke(input) },
  checked: async (p: Promise<{ success: boolean; summary: string }>) => {
    const r = await p
    if (!r.success) throw new Error(r.summary || 'Email operation failed')
    return r
  },
}))

/** Re-import the module (fresh memoization slot), then arm the worker mock for the scenario. */
async function freshFonts(): Promise<{ load: () => Promise<string[]>; fallback: string[] }> {
  invoke.mockReset()
  vi.resetModules()
  const mod = await import('./systemFonts')
  return { load: mod.loadSystemFonts, fallback: mod.FALLBACK_FONT_FAMILIES }
}

describe('loadSystemFonts', () => {
  it('returns the families the worker enumerated on this machine', async () => {
    const { load } = await freshFonts()
    invoke.mockResolvedValue({ success: true, summary: 'Found 2 system font(s)', fonts: ['Georgia', 'Helvetica'] })
    await expect(load()).resolves.toEqual(['Georgia', 'Helvetica'])
    expect(invoke).toHaveBeenCalledWith({})
  })

  it('falls back to standard families when enumeration fails', async () => {
    const { load, fallback } = await freshFonts()
    invoke.mockRejectedValue(new Error('System fonts cannot be enumerated'))
    await expect(load()).resolves.toEqual(fallback)
  })

  it('falls back when the worker answers an empty list', async () => {
    const { load, fallback } = await freshFonts()
    invoke.mockResolvedValue({ success: true, summary: 'Found 0 system font(s)', fonts: [] })
    await expect(load()).resolves.toEqual(fallback)
  })
})
