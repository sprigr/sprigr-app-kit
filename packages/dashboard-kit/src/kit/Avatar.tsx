/** Initials avatar on the brand gradient. A caller's own `color` keeps white initials. */
export function Avatar({ name, color, size = 26 }: { name?: string; color?: string; size?: number }) {
  const initials = (name || '?')
    .split(' ')
    .map((s) => s[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();
  return (
    <span
      className="inline-flex items-center justify-center rounded-full font-medium shrink-0"
      style={{ width: size, height: size, color: color ? '#fff' : 'var(--brand-ink)', background: `linear-gradient(135deg, ${color ?? 'var(--brand-lime)'}, var(--brand-sage))`, fontSize: Math.max(9, size * 0.38), boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.15)' }}
    >
      {initials}
    </span>
  );
}
