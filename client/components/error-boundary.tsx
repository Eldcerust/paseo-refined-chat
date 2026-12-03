import React from "react";
import { Text, View } from "react-native";

interface ErrorBoundaryProps {
  label: string;
  fallbackText?: string;
  foreground?: string;
  surface?: string;
  border?: string;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  failed: boolean;
}

/**
 * Isolates a single timeline card or panel so an unexpected payload or mobile
 * rendering error degrades that one row to plain text instead of crashing the
 * entire chat screen.
 */
export class PluginErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    console.warn(`Refined Chat: ${this.props.label} failed to render`, error);
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.failed && prevProps.fallbackText !== this.props.fallbackText) {
      this.setState({ failed: false });
    }
  }

  override render(): React.ReactNode {
    if (!this.state.failed) return this.props.children;
    const text = this.props.fallbackText?.trim();
    return (
      <View
        style={{
          padding: 10,
          marginVertical: 4,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: this.props.border ?? "rgba(128,128,128,0.25)",
          backgroundColor: this.props.surface ?? "transparent",
          gap: 4,
        }}
      >
        <Text
          style={{
            fontSize: 11,
            fontWeight: "600",
            color: this.props.foreground ?? "#94a3b8",
          }}
        >
          {this.props.label} (fallback view)
        </Text>
        {text ? (
          <Text
            style={{
              fontSize: 12,
              lineHeight: 18,
              color: this.props.foreground ?? "#e2e8f0",
            }}
          >
            {text.length > 2000 ? `${text.slice(0, 2000)}\n…` : text}
          </Text>
        ) : null}
      </View>
    );
  }
}

interface WithThemeLike {
  theme?: { colors?: { foreground?: string; surface0?: string } };
}

export function withErrorBoundary<P extends WithThemeLike>(
  Component: React.ComponentType<P>,
  label: string,
  extractFallback?: (props: P) => string | undefined,
): React.ComponentType<P> {
  function SafeWrapper(props: P) {
    const colors = props.theme?.colors;
    return (
      <PluginErrorBoundary
        label={label}
        fallbackText={extractFallback?.(props)}
        foreground={colors?.foreground}
        surface={colors?.surface0}
      >
        <Component {...props} />
      </PluginErrorBoundary>
    );
  }
  SafeWrapper.displayName = `Safe(${Component.displayName ?? Component.name ?? label})`;
  return SafeWrapper;
}
