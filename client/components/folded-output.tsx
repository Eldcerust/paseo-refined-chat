import React, { useMemo, useState } from "react";
import { Text, View } from "react-native";
import type { TextStyle } from "react-native";
import { planFold, useFold } from "../fold";
import { FoldBar } from "./fold-bar";
import { renderTerminalOutput, type OpenOutputPath } from "./syntax-highlight";
import { selectionCodeText } from "./selection-actions";
import type { ExtendedThemeTokens } from "./theme-tokens";
import { androidTextProps, chunkLines, isAndroid, selectableOnPlatform } from "./android-compat";

interface FoldedOutputProps {
  text: string;
  /** Lines kept visible; zero draws the whole output. */
  limit: number;
  tokens: ExtendedThemeTokens;
  textStyle: TextStyle | TextStyle[];
  /** How a run of lines is drawn; the default colours it like terminal output. */
  render?: (text: string) => React.ReactNode;
  /** Makes the paths the output names pressable; absent, they stay plain text. */
  onPath?: OpenOutputPath;
  /** True while the owning command is still streaming output. */
  streaming?: boolean;
}

const ANDROID_PAGE_LINES = 160;
const ANDROID_CHUNK_LINES = 40;
const ANDROID_MAX_SINGLE_TEXT_LINES = 60;
const ANDROID_MAX_SINGLE_TEXT_CHARS = 10_000;

/**
 * Text output that folds to its start and its end. The middle of a long output
 * is rarely what the reader came for, and the end is where the error and the
 * summary are, so both ends stay and the middle sits behind one control.
 */
export function FoldedOutput({
  text,
  limit,
  tokens,
  textStyle,
  render,
  onPath,
  streaming = false,
}: FoldedOutputProps) {
  const draw = render ?? ((run: string) => renderTerminalOutput(run, tokens, onPath));
  const trimmed = text.replace(/\s+$/, "");
  const lines = useMemo(() => trimmed.split("\n"), [trimmed]);
  const effectiveLimit =
    isAndroid && limit === 0 && lines.length > ANDROID_PAGE_LINES ? ANDROID_PAGE_LINES : limit;
  const plan = useMemo(
    () => planFold(lines.length, effectiveLimit, "headTail"),
    [lines.length, effectiveLimit],
  );
  const { folded, open, setOpen } = useFold(trimmed, plan);
  const [androidCap, setAndroidCap] = useState(ANDROID_PAGE_LINES);
  const selectable = selectableOnPlatform(streaming);

  const renderTextBlock = (content: string, blockLines: readonly string[], keyPrefix: string) => {
    // On Android, break large output into bounded plain <Text> chunks so a huge
    // build/test log never builds a single giant SpannableStringBuilder.
    if (
      isAndroid &&
      (streaming ||
        blockLines.length > ANDROID_MAX_SINGLE_TEXT_LINES ||
        content.length > ANDROID_MAX_SINGLE_TEXT_CHARS)
    ) {
      return chunkLines(blockLines, ANDROID_CHUNK_LINES).map((chunk, idx) => (
        <Text
          key={`${keyPrefix}-${idx}`}
          selectable={selectable}
          {...androidTextProps}
          {...selectionCodeText}
          style={textStyle}
        >
          {chunk}
        </Text>
      ));
    }
    return (
      <Text selectable={selectable} {...androidTextProps} {...selectionCodeText} style={textStyle}>
        {draw(content)}
      </Text>
    );
  };

  if (!plan || !folded) {
    if (isAndroid && lines.length > androidCap) {
      const visible = lines.slice(0, androidCap);
      return (
        <View>
          {renderTextBlock(visible.join("\n"), visible, "exp")}
          <FoldBar
            hidden={lines.length - visible.length}
            open={false}
            tokens={tokens}
            onPress={() => setAndroidCap((cap) => cap + ANDROID_PAGE_LINES)}
          />
          {open ? (
            <FoldBar hidden={plan?.hidden ?? 0} open tokens={tokens} onPress={() => setOpen(false)} />
          ) : null}
        </View>
      );
    }
    return (
      <View>
        {renderTextBlock(text, lines, "all")}
        {open ? (
          <FoldBar hidden={plan?.hidden ?? 0} open tokens={tokens} onPress={() => setOpen(false)} />
        ) : null}
      </View>
    );
  }

  const headLines = lines.slice(0, plan.head);
  const tailLines = plan.tail > 0 ? lines.slice(lines.length - plan.tail) : [];

  return (
    <View>
      {renderTextBlock(headLines.join("\n"), headLines, "head")}
      <FoldBar hidden={plan.hidden} open={false} tokens={tokens} onPress={() => setOpen(true)} />
      {tailLines.length > 0 ? renderTextBlock(tailLines.join("\n"), tailLines, "tail") : null}
    </View>
  );
}
