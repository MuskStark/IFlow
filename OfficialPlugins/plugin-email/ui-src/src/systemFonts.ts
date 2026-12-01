import { checked, rpc } from './sdk'

/** Families offered when the worker cannot enumerate installed fonts (e.g. a fontconfig-less server). */
export const FALLBACK_FONT_FAMILIES = ['Arial', 'Georgia', 'Helvetica', 'Times New Roman', 'Trebuchet MS', 'Verdana']

let cached: Promise<string[]> | undefined

/**
 * Font family names installed on this machine. The sandboxed iframe cannot enumerate OS fonts, so
 * the list comes from the worker's `email_fonts_list` RPC (the worker runs on the same machine as
 * the UI). Any failure degrades to the small fallback list so the editor always has a font picker.
 */
export function loadSystemFonts(): Promise<string[]> {
  cached ??= checked(rpc.email_fonts_list({}))
    .then(result => (result.fonts.length ? result.fonts : FALLBACK_FONT_FAMILIES))
    .catch(() => FALLBACK_FONT_FAMILIES)
  return cached
}
