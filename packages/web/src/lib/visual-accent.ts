/**
 * Translates legacy Tailwind-gradient identifiers persisted in project and app
 * data into a small semantic palette that the desktop can render safely.
 */
const VISUAL_ACCENT_BY_LEGACY_COLOR: Record<string, string> = {
  'from-primary': 'visual-accent-indigo',
  'from-cyan-500': 'visual-accent-blue',
  'from-blue-500': 'visual-accent-blue',
  'from-blue-600': 'visual-accent-blue',
  'from-indigo-500': 'visual-accent-slate',
  'from-violet-500': 'visual-accent-slate',
  'from-purple-500': 'visual-accent-slate',
  'from-emerald-500': 'visual-accent-green',
  'from-green-500': 'visual-accent-green',
  'from-yellow-500': 'visual-accent-amber',
  'from-amber-500': 'visual-accent-amber',
  'from-orange-500': 'visual-accent-orange',
  'from-red-500': 'visual-accent-red',
  'from-pink-500': 'visual-accent-rose',
};

export function resolveVisualAccentClass(color?: string): string {
  return VISUAL_ACCENT_BY_LEGACY_COLOR[color ?? ''] ?? 'visual-accent-indigo';
}
