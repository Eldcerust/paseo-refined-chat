import { useEffect, useRef, useState } from "react";
import { Platform, type TextProps } from "react-native";

export const isAndroid = Platform.OS === "android";

/**
 * Simple break strategy avoids Android 14+/RN 0.81 StaticLayout crashes and
 * heavy hyphenation passes on dense technical text and nested spans.
 */
export const androidTextProps: Pick<TextProps, "textBreakStrategy"> = isAndroid
  ? { textBreakStrategy: "simple" }
  : {};

/**
 * On Android, mutating text inside a `selectable` TextView while streaming or
 * ticking can crash `android.widget.Editor` / `SpannableStringBuilder`.
 */
export function selectableOnPlatform(streaming = false): boolean {
  return !(isAndroid && streaming);
}

/**
 * On Android, `selectable` breaks `numberOfLines` truncation and can trigger
 * native span/truncation crashes.
 */
export const selectableWithLineLimit = !isAndroid;

/**
 * Throttles rapid streaming updates on Android so Hermes and Fabric do not
 * re-parse and re-measure full Markdown/reasoning trees on every token chunk.
 * Flushes immediately when `active` transitions to false.
 */
export function useThrottledValue<T>(value: T, active: boolean, intervalMs = 120): T {
  const [shown, setShown] = useState(value);
  const lastUpdate = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!isAndroid || !active) {
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
      }
      lastUpdate.current = Date.now();
      setShown(value);
      return;
    }

    const now = Date.now();
    const elapsed = now - lastUpdate.current;
    if (elapsed >= intervalMs) {
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
      }
      lastUpdate.current = now;
      setShown(value);
      return;
    }

    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      lastUpdate.current = Date.now();
      setShown(value);
    }, intervalMs - elapsed);

    return () => {
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
      }
    };
  }, [value, active, intervalMs]);

  return isAndroid && active ? shown : value;
}

/** Groups lines into bounded multi-line strings so Android mounts far fewer native Text views. */
export function chunkLines(lines: readonly string[], chunkSize = 40): string[] {
  if (lines.length === 0) return [];
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += chunkSize) {
    out.push(lines.slice(i, i + chunkSize).join("\n"));
  }
  return out;
}
