/** Light or night: Settings → General → Look. Remembered here too, so Pulse opens in it without a flash. */
export type Look = 'light' | 'dark' | 'system'

const KEY = 'pulse.look'

export function applyLook(look: Look | undefined): void {
  const value = look ?? 'light'
  document.documentElement.dataset.theme = value
  try {
    localStorage.setItem(KEY, value)
  } catch {
    // Only saves a flash of the light look on opening.
  }
}

/** Before anything is drawn: the look chosen last time. */
export function startLook(): void {
  try {
    const saved = localStorage.getItem(KEY)
    if (saved === 'light' || saved === 'dark' || saved === 'system') document.documentElement.dataset.theme = saved
  } catch {
    // Light, then.
  }
}
