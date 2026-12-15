import { Box, Text } from "ink";
import type { ReactNode } from "react";

export interface WorkbenchPaneHeaderProps {
  title: string;
  meta?: string;
  focused: boolean;
  width: number;
  showRule?: boolean;
  actions?: ReactNode;
}

/** Flat Codex-style pane header: text strip, muted controls, one rule. */
export function WorkbenchPaneHeader({
  title,
  meta,
  focused,
  width,
  showRule = true,
  actions
}: WorkbenchPaneHeaderProps): React.JSX.Element {
  return (
    <Box flexDirection="column" flexShrink={0}>
      <Box height={1} justifyContent="space-between">
        <Box flexShrink={1}>
          <Text bold color={focused ? "cyan" : "white"}>
            {title}
          </Text>
          {meta ? (
            <Text dimColor wrap="truncate-middle">
              {" "}
              {meta}
            </Text>
          ) : null}
        </Box>
        {actions ? <Box flexShrink={0}>{actions}</Box> : null}
      </Box>
      {showRule ? (
        <Box
          height={1}
          width="100%"
          borderStyle="single"
          borderColor="gray"
          borderTop={false}
          borderLeft={false}
          borderRight={false}
          borderBottom
        />
      ) : null}
    </Box>
  );
}

/** One-line, muted pane footer used for status/help text. */
export function WorkbenchPaneFooter({
  children,
  color
}: {
  children: ReactNode;
  color?: string;
}): React.JSX.Element {
  return (
    <Box height={1} flexShrink={0}>
      <Text {...(color ? { color } : {})} dimColor={color === undefined}>
        {children}
      </Text>
    </Box>
  );
}

export function truncateTail(value: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (value.length <= maxWidth) return value;
  if (maxWidth === 1) return "…";
  return `…${value.slice(-(maxWidth - 1))}`;
}

export function truncateHead(value: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (value.length <= maxWidth) return value;
  if (maxWidth === 1) return "…";
  return `${value.slice(0, maxWidth - 1)}…`;
}
