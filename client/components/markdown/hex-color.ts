const HEX_RE = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})/gi;
const ISSUE_PREFIX_RE =
  /(?:\b(?:pr|pull[ \t]+requests?|issues?)|\b(?:refs?|fix(?:es)?|clos(?:e[sd]?|ing)|resolves?))[ \t]*(?:[:\u2013\u2014-][ \t]*)?$/i;
const DIGITS_ONLY_RE = /^#[0-9]+$/;
const BLOCKED_BEFORE_ASCII = new Set(["_", "/", "#", "?", "=", "&", "%", ".", "-"]);
const BLOCKED_AFTER_ASCII = new Set(["_", "-"]);
const NON_WORD_UNICODE_RE =
  /[\s\u00a0-\u00bf\u2000-\u2bff\u3000-\u303f\ud800-\udfff\ufe00-\ufe0f\uff00-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/;

/** Hermes-safe letter/digit check that avoids ES2018 Unicode property escapes and lookbehind RegExp syntax. */
function isLetterOrDigit(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  if (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  ) {
    return true;
  }
  if (code < 0x00c0) return false;
  return ch.toLowerCase() !== ch.toUpperCase() || !NON_WORD_UNICODE_RE.test(ch);
}

function isBlockedBefore(ch: string | undefined): boolean {
  if (!ch) return false;
  return BLOCKED_BEFORE_ASCII.has(ch) || isLetterOrDigit(ch);
}

function isBlockedAfter(ch: string | undefined): boolean {
  if (!ch) return false;
  return BLOCKED_AFTER_ASCII.has(ch) || isLetterOrDigit(ch);
}

export function hexMatches(text: string, prefix = ""): Array<{ index: number; hex: string }> {
  if (!text.includes("#")) return [];
  const matches: Array<{ index: number; hex: string }> = [];
  HEX_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HEX_RE.exec(text)) !== null) {
    const hex = match[0];
    const index = match.index;
    const before = index > 0 ? text[index - 1] : undefined;
    const after = text[index + hex.length];
    if (isBlockedBefore(before) || isBlockedAfter(after)) continue;
    if (DIGITS_ONLY_RE.test(hex) && ISSUE_PREFIX_RE.test(prefix + text.slice(0, index))) continue;
    matches.push({ index, hex });
  }
  return matches;
}

export function hexChannels(hex: string) {
  let value = hex.slice(1);
  if (value.length <= 4) value = [...value].map((c) => c + c).join("");
  const r = parseInt(value.slice(0, 2), 16);
  const g = parseInt(value.slice(2, 4), 16);
  const b = parseInt(value.slice(4, 6), 16);
  const alpha = value.length === 8 ? parseInt(value.slice(6, 8), 16) / 255 : 1;
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  const delta = max - min;
  const l = (max + min) / 2;
  const hue = !delta
    ? 0
    : max === r / 255
      ? ((g - b) / 255 / delta + 6) % 6
      : max === g / 255
        ? (b - r) / 255 / delta + 2
        : (r - g) / 255 / delta + 4;
  return {
    r,
    g,
    b,
    alpha,
    h: Math.round(hue * 60),
    s: Math.round(delta ? (delta / (1 - Math.abs(2 * l - 1))) * 100 : 0),
    l: Math.round(l * 100),
  };
}

/** Converts 3/4/6/8-digit CSS hex into an Android-safe `rgba(...)` color string. */
export function hexToRgba(hex: string): string {
  const { r, g, b, alpha } = hexChannels(hex);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return hex;
  return `rgba(${r}, ${g}, ${b}, ${Number(alpha.toFixed(3))})`;
}
