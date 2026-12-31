// Keep the source text intact. Shared context may be repeated across requests,
// but timing/shot boundaries must never be copied from another shot.
export function optimize(source: string, context: string, refinement?: string) {
  const parts: string[] = [];
  const base = source.trim();
  if (context.trim() && !base.includes(context.trim()))
    parts.push(context.trim());
  parts.push(base);
  if (refinement && !parts.some((p) => p.includes(refinement.trim())))
    parts.push(refinement.trim());
  return parts.length === 1
    ? source
    : parts
        .map((p, i) =>
          i && !/[。！？；，.!?]$/.test(parts[i - 1]!) ? '。' + p : p,
        )
        .join('');
}
