const MAX_COLOR_CACHE = 512;
const colorNormCache = new Map<string, string | null>();

function resolveColorString(raw: string): string | null {
    const cached = colorNormCache.get(raw);
    if (cached !== undefined) return cached;
    const s = raw.trim();
    let result: string | null = s || null;
    if (result) {
        const lower = s.toLowerCase();
        if (lower === 'na' || lower === 'nan') {
            result = null;
        } else if (s.length === 9 && s.charCodeAt(0) === 35 /* '#' */) {
            const hex8 = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})$/.exec(s);
            if (hex8 && parseInt(hex8[1] ?? 'ff', 16) === 0) result = null;
        } else if ((lower.startsWith('rgba(')) && /^rgba\([^)]*,\s*0(?:\.0+)?\s*\)$/i.test(s)) {
            result = null;
        }
    }
    if (colorNormCache.size >= MAX_COLOR_CACHE) colorNormCache.clear();
    colorNormCache.set(raw, result);
    return result;
}

/**
 * Pine `na` color (and fully-transparent colors) mean "hide this segment".
 * Detect them so the model carries no color rather than a bogus one.
 */
export function isVisibleColor(color: unknown): color is string {
    return typeof color === 'string' && resolveColorString(color) !== null;
}

/** Returns the color string if visible, else the fallback (default undefined). */
export function normColor(color: unknown, fallback?: string): string | undefined {
    if (typeof color !== 'string') return fallback;
    return resolveColorString(color) ?? fallback;
}

/**
 * Fully transparent per-point override, emitted for bars whose evaluated Pine
 * color is `na`: the renderer draws nothing for that bar's segment while the
 * point itself survives (fills keep their anchor, values stay readable).
 */
export const INVISIBLE_COLOR = '#00000000';
