/**
 * Minimal ambient typing for jsdom (the package ships no TypeScript types of its own).
 * Only what `injectScript.test.ts` needs: constructing a fake page and reaching into its
 * window realm. Declared loosely on purpose — this is test scaffolding, not API surface.
 */
declare module 'jsdom' {
  export class JSDOM {
    constructor(html?: string, options?: Record<string, unknown>)
    window: any
  }
}
