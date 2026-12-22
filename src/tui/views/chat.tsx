import { Box, Text } from "ink";
import { DARK_THEME, type TuiThemePalette } from "../theme.js";
import type { TuiManagementSnapshot } from "../management.js";
import type { TuiState, TuiTask, TuiWorker, WorkerSession } from "../store.js";
import {
  renderMarkdownLines,
  type MarkdownLineVariant,
  type MarkdownSpan
} from "../markdown.js";
import {
  type ComposerLayout,
  type ComposerState,
  layoutComposerLines
} from "../composer.js";
import type { RendererContribution } from "../../plugins/index.js";
import { formatDurationShort, type ScheduleSnapshot } from "../scheduler.js";
import type { GoalModeState } from "../goal.js";
import {
  computeScrollbarGeometry,
  normalizeTranscriptSelection,
  selectionRangeForLine,
  wrapTextLines,
  type TranscriptSelection
} from "../mouse.js";
import {
  Clickable,
  Panel,
  oneLine,
  taskStatusPresentation,
  type RegisterClick
} from "./primitives.js";

export interface ActiveActorInfo {
  readonly actor: "planner" | "worker" | "reviewer";
  readonly roleLabel: string;
  readonly shortLabel: string;
  readonly detail: string;
}

export const SPINNER_FRAMES = [
  "⠋",
  "⠙",
  "⠹",
  "⠸",
  "⠼",
  "⠴",
  "⠦",
  "⠧",
  "⠇",
  "⠏"
] as const;

export interface TranscriptLine {
  readonly key: string;
  readonly kind: "spacer" | "user" | "planner" | "worker" | "system" | "error";
  readonly text: string;
  readonly spans?: readonly MarkdownSpan[];
  readonly variant?: MarkdownLineVariant;
  readonly firstLine?: boolean;
  readonly lastLine?: boolean;
  readonly softWrappedFromPrev?: boolean;
  readonly streaming?: boolean;
  readonly taskId?: string;
  readonly durationMs?: number;
}

export function ChatPage({
  state,
  snapshot,
  cwd,
  composer,
  composerLayout,
  showSoftwareCursor,
  visibleLines,
  visibleStartIndex,
  totalLines,
  viewportLines,
  scrollOffset,
  hiddenOlder,
  hiddenNewer,
  hasExecution,
  activeActor,
  activeWorkerSession,
  activeWorkerDurationLabel,
  spinnerIcon,
  elapsedLabel,
  selection,
  transcriptLinesRef,
  composerInputRef,
  palette,
  wide,
  registerClick,
  onReturnToPlanner,
  onDismissBtw,
  onClearQueue,
  goalMode,
  scheduleSnapshot,
  nowMs,
  onGoalPauseToggle,
  onGoalStop,
  onScheduleList,
  onScheduleClear
}: {
  state: TuiState;
  snapshot: TuiManagementSnapshot;
  cwd: string;
  composer: ComposerState;
  composerLayout: ComposerLayout;
  showSoftwareCursor: boolean;
  visibleLines: readonly TranscriptLine[];
  visibleStartIndex: number;
  totalLines: number;
  viewportLines: number;
  scrollOffset: number;
  hiddenOlder: boolean;
  hiddenNewer: boolean;
  hasExecution: boolean;
  activeActor: ActiveActorInfo | null;
  activeWorkerSession: WorkerSession | null;
  activeWorkerDurationLabel: string | null;
  spinnerIcon: string;
  elapsedLabel: string;
  selection: TranscriptSelection | null;
  transcriptLinesRef: React.RefObject<unknown>;
  composerInputRef: React.RefObject<unknown>;
  palette: TuiThemePalette;
  wide: boolean;
  registerClick: RegisterClick;
  onReturnToPlanner: () => void;
  onDismissBtw: () => void;
  onClearQueue: () => void;
  goalMode: GoalModeState | null;
  scheduleSnapshot: ScheduleSnapshot | null;
  nowMs: number;
  onGoalPauseToggle: () => void;
  onGoalStop: () => void;
  onScheduleList: () => void;
  onScheduleClear: () => void;
}): React.JSX.Element {
  const showScrollbar = totalLines > 0;
  const normalizedSelection = selection
    ? normalizeTranscriptSelection(selection)
    : null;
  const composerPlaceholder = activeWorkerSession
    ? `Message ${activeWorkerSession.role} (${activeWorkerSession.taskId})…`
    : state.busy
      ? "Enter steer (after tool call) · Tab queue (after turn) · /btw observe…"
      : "Describe a goal…";
  return (
    <Box
      flexDirection="column"
      flexGrow={1}
      justifyContent="space-between"
      overflow="hidden"
    >
      {activeWorkerSession ? (
        <Box
          paddingX={1}
          justifyContent="space-between"
          borderStyle="single"
          borderTop={false}
          borderLeft={false}
          borderRight={false}
          borderColor={palette.border}
          flexShrink={0}
        >
          <Box flexShrink={1} marginRight={1}>
            <Text wrap="truncate-end">
              <Text bold color={palette.workerRole}>
                {activeWorkerSession.kind === "observer"
                  ? "◎"
                  : activeWorkerSession.kind === "reviewer"
                    ? "◈"
                    : "▸"}{" "}
                Worker Chat
              </Text>
              <Text dimColor> · </Text>
              <Text bold color={palette.accent}>
                {activeWorkerSession.role}
              </Text>
              <Text dimColor> ({activeWorkerSession.taskId}) · </Text>
              <Text>{activeWorkerSession.title}</Text>
              <Text dimColor> [{activeWorkerSession.status}]</Text>
              {activeWorkerDurationLabel ? (
                <Text color={palette.accent}>
                  {" "}
                  · ⏱ {activeWorkerDurationLabel}
                </Text>
              ) : null}
            </Text>
          </Box>
          <Box flexShrink={0}>
            <Clickable
              id="worker-chat-back-planner"
              registerClick={registerClick}
              onClick={onReturnToPlanner}
            >
              <Text
                color={palette.primaryButtonFg}
                backgroundColor={palette.primaryButtonBg}
                bold
              >
                {" ← Planner "}
              </Text>
            </Clickable>
          </Box>
        </Box>
      ) : null}

      <Box
        flexDirection="row"
        flexGrow={1}
        paddingLeft={1}
        paddingTop={1}
        overflow="hidden"
      >
        <Box flexDirection="column" flexGrow={1} overflow="hidden">
          {hiddenOlder || hiddenNewer ? (
            <Box justifyContent="flex-end">
              <Text dimColor>
                {hiddenOlder ? "↑ wheel / PgUp older" : "top"}
                {hiddenNewer ? " · ↓ wheel / PgDn newer" : ""}
              </Text>
            </Box>
          ) : null}
          {visibleLines.length === 0 ? (
            activeWorkerSession ? (
              <Box flexDirection="column" marginTop={1}>
                <Text bold color={palette.workerRole}>
                  {activeWorkerSession.kind === "observer" ? "◎" : "▸"}{" "}
                  {activeWorkerSession.role} · {activeWorkerSession.taskId}
                </Text>
                <Text dimColor>{activeWorkerSession.title}</Text>
                <Box marginTop={1}>
                  <Text dimColor>
                    Send a message directly to this worker, or click ← Planner
                    (/planner) to return.
                  </Text>
                </Box>
              </Box>
            ) : (
              <Box flexDirection="column" marginTop={1}>
                <Text bold color={palette.accent}>
                  ◆ ATeam
                  <Text dimColor bold={false}>
                    {" "}
                    · planner {snapshot.plannerHarness} · worker{" "}
                    {snapshot.workerHarness}
                  </Text>
                </Text>
                <Text dimColor wrap="truncate-middle">
                  Workspace: {cwd}
                </Text>
                <Box marginTop={1} flexDirection="column">
                  <Text>Ask the planner to plan, build, or debug.</Text>
                  <Text dimColor wrap="truncate-end">
                    Type /help · /goal · /schedule · /btw · Ctrl+B/O/T docks.
                  </Text>
                </Box>
              </Box>
            )
          ) : (
            <Box
              ref={transcriptLinesRef as React.Ref<never>}
              flexDirection="column"
            >
              {visibleLines.map((line, offset) => {
                const lineIndex = visibleStartIndex + offset;
                const selectionRange = normalizedSelection
                  ? selectionRangeForLine(
                      lineIndex,
                      line.text.length,
                      normalizedSelection
                    )
                  : null;
                return (
                  <TranscriptLineRow
                    key={line.key}
                    line={line}
                    selectionRange={selectionRange}
                    palette={palette}
                  />
                );
              })}
            </Box>
          )}
          {activeWorkerSession?.busy ||
          (activeWorkerSession && activeWorkerSession.startedAt !== null) ? (
            <Box marginTop={visibleLines.length > 0 ? 1 : 0}>
              <Text color={palette.workerRole} bold>
                {spinnerIcon} {activeWorkerSession.role} (
                {activeWorkerSession.taskId})
              </Text>
              <Text dimColor>
                {" "}
                {activeWorkerSession.busy ? "replying…" : "working…"}
                {activeWorkerDurationLabel
                  ? ` · ${activeWorkerDurationLabel}`
                  : ""}
              </Text>
            </Box>
          ) : !activeWorkerSession && activeActor ? (
            <Box marginTop={visibleLines.length > 0 ? 1 : 0}>
              <Text
                color={
                  activeActor.actor === "worker"
                    ? palette.workerRole
                    : activeActor.actor === "reviewer"
                      ? palette.accentSecondary
                      : palette.accent
                }
                bold
              >
                {spinnerIcon} {activeActor.roleLabel}
              </Text>
              <Text dimColor wrap="truncate-end">
                {" "}
                {activeActor.detail} · {elapsedLabel}
              </Text>
            </Box>
          ) : null}
        </Box>
        {showScrollbar ? (
          <TranscriptScrollbar
            totalLines={totalLines}
            viewportLines={viewportLines}
            scrollOffset={scrollOffset}
            palette={palette}
          />
        ) : null}
      </Box>

      <Box flexDirection="column" flexShrink={0}>
        {hasExecution ? (
          <Box flexDirection={wide ? "row" : "column"} marginTop={1}>
            <Panel
              title="Task graph"
              width={wide ? "50%" : "100%"}
              palette={palette}
            >
              {state.tasks.length === 0 ? (
                <Text dimColor>No plan yet.</Text>
              ) : (
                state.tasks.map((task) => <TaskRow key={task.id} task={task} />)
              )}
            </Panel>
            <Panel
              title="Workers"
              width={wide ? "50%" : "100%"}
              marginLeft={wide ? 1 : 0}
              marginTop={wide ? 0 : 1}
              palette={palette}
            >
              {state.workers.length === 0 ? (
                <Text dimColor>Workers appear here after planning.</Text>
              ) : (
                state.workers.map((worker) => (
                  <WorkerRow key={worker.taskId} worker={worker} />
                ))
              )}
            </Panel>
          </Box>
        ) : null}

        {state.btwObserver ? (
          <Box
            marginTop={1}
            flexDirection="column"
            borderStyle="round"
            borderColor={
              state.btwObserver.status === "failed"
                ? palette.danger
                : palette.accentSecondary
            }
            paddingX={1}
          >
            <Box justifyContent="space-between">
              <Text wrap="truncate-end">
                <Text bold color={palette.accentSecondary}>
                  {state.btwObserver.status === "running" ? spinnerIcon : "◎"}{" "}
                  BTW Observer
                </Text>
                <Text dimColor> ({state.btwObserver.id}) · </Text>
                <Text>{state.btwObserver.question}</Text>
              </Text>
              <Clickable
                id="btw-observer-dismiss"
                registerClick={registerClick}
                onClick={onDismissBtw}
              >
                <Text dimColor> [×] </Text>
              </Clickable>
            </Box>
            <Text wrap="wrap" dimColor={state.btwObserver.answer.length === 0}>
              {state.btwObserver.answer.length > 0
                ? state.btwObserver.answer.split("\n").slice(0, 4).join("\n")
                : "Observing live session state…"}
            </Text>
          </Box>
        ) : null}

        {goalMode ? (
          <Box
            marginTop={1}
            paddingX={1}
            justifyContent="space-between"
            borderStyle="single"
            borderTop={false}
            borderBottom={false}
            borderRight={false}
            borderColor={
              goalMode.status === "blocked" || goalMode.status === "max_rounds"
                ? palette.warning
                : palette.accent
            }
          >
            <Text wrap="truncate-end">
              <Text bold color={palette.accent}>
                {goalMode.status === "running" ? spinnerIcon : "🎯"} Goal [
                {goalMode.status} · {goalMode.currentRound}/{goalMode.maxRounds}
                ]
              </Text>
              <Text dimColor> · </Text>
              <Text>{oneLine(goalMode.objective).slice(0, 52)}</Text>
              {goalMode.verifyCommand ? (
                <Text dimColor>
                  {" "}
                  · verify: {oneLine(goalMode.verifyCommand).slice(0, 24)}
                </Text>
              ) : null}
            </Text>
            <Box flexShrink={0}>
              {goalMode.status === "running" ||
              goalMode.status === "paused" ||
              goalMode.status === "blocked" ||
              goalMode.status === "max_rounds" ? (
                <Clickable
                  id="goal-pause-resume-btn"
                  registerClick={registerClick}
                  onClick={onGoalPauseToggle}
                >
                  <Text dimColor>
                    {goalMode.status === "running" ? " [Pause] " : " [Resume] "}
                  </Text>
                </Clickable>
              ) : null}
              <Clickable
                id="goal-stop-btn"
                registerClick={registerClick}
                onClick={onGoalStop}
              >
                <Text dimColor> [Stop] </Text>
              </Clickable>
            </Box>
          </Box>
        ) : null}

        {scheduleSnapshot && scheduleSnapshot.activeCount > 0 ? (
          <Box
            marginTop={1}
            paddingX={1}
            justifyContent="space-between"
            borderStyle="single"
            borderTop={false}
            borderBottom={false}
            borderRight={false}
            borderColor={palette.accentSecondary}
          >
            <Text wrap="truncate-end">
              <Text bold color={palette.accentSecondary}>
                ⏰ Schedules ({scheduleSnapshot.activeCount})
              </Text>
              {scheduleSnapshot.nextJob ? (
                <>
                  <Text dimColor>
                    {" "}
                    · next {scheduleSnapshot.nextJob.id} in{" "}
                    {scheduleSnapshot.nextJob.nextRunAt !== null
                      ? formatDurationShort(
                          Math.max(
                            0,
                            scheduleSnapshot.nextJob.nextRunAt - nowMs
                          )
                        )
                      : "now"}
                    :{" "}
                  </Text>
                  <Text>
                    {oneLine(scheduleSnapshot.nextJob.prompt).slice(0, 46)}
                  </Text>
                </>
              ) : null}
            </Text>
            <Box flexShrink={0}>
              <Clickable
                id="schedule-list-btn"
                registerClick={registerClick}
                onClick={onScheduleList}
              >
                <Text dimColor> [List] </Text>
              </Clickable>
              <Clickable
                id="schedule-clear-btn"
                registerClick={registerClick}
                onClick={onScheduleClear}
              >
                <Text dimColor> [Clear] </Text>
              </Clickable>
            </Box>
          </Box>
        ) : null}

        {state.queuedPrompts.length > 0 ? (
          <Box
            marginTop={1}
            paddingX={1}
            justifyContent="space-between"
            borderStyle="single"
            borderTop={false}
            borderBottom={false}
            borderRight={false}
            borderColor={
              state.pendingSteer ? palette.accent : palette.warning
            }
          >
            <Text wrap="truncate-end">
              {state.pendingSteer ? (
                <>
                  <Text bold color={palette.accent}>
                    ⚡ Steer pending
                  </Text>
                  <Text dimColor>
                    {" "}
                    (waiting for tool call
                    {state.activeToolCalls[0]?.title
                      ? ` ${state.activeToolCalls[0].title}`
                      : ""}
                    ):{" "}
                  </Text>
                  <Text>{oneLine(state.pendingSteer.text).slice(0, 56)}</Text>
                </>
              ) : (
                <>
                  <Text bold color={palette.warning}>
                    ↳ Queued ({state.queuedPrompts.length}):
                  </Text>{" "}
                  {state.queuedPrompts
                    .slice(0, 2)
                    .map(
                      (item) =>
                        `${item.mode === "steer" ? "⚡" : "⇥"}${oneLine(item.text).slice(0, 48)}`
                    )
                    .join("  ·  ")}
                  {state.queuedPrompts.length > 2
                    ? `  +${state.queuedPrompts.length - 2} more`
                    : ""}
                </>
              )}
            </Text>
            <Clickable
              id="queue-clear-btn"
              registerClick={registerClick}
              onClick={onClearQueue}
            >
              <Text dimColor> [Clear] </Text>
            </Clickable>
          </Box>
        ) : null}

        <Box
          marginTop={1}
          flexDirection="column"
          borderStyle="round"
          borderColor={
            activeWorkerSession
              ? palette.workerRole
              : state.busy
                ? palette.warning
                : palette.borderFocused
          }
          paddingX={1}
        >
          <Box>
            <Box flexShrink={0}>
              <Text
                bold
                color={
                  activeWorkerSession
                    ? palette.workerRole
                    : state.busy
                      ? palette.warning
                      : palette.accent
                }
              >
                {activeWorkerSession ? `@${activeWorkerSession.taskId} › ` : "› "}
              </Text>
            </Box>
            <Box
              ref={composerInputRef as React.Ref<never>}
              flexDirection="column"
              flexGrow={1}
            >
              <ComposerView
                composer={composer}
                layout={composerLayout}
                showSoftwareCursor={showSoftwareCursor}
                placeholder={composerPlaceholder}
              />
            </Box>
          </Box>
        </Box>
      </Box>
    </Box>
  );
}

export const ChatView = ChatPage;

export function TranscriptLineRow({
  line,
  selectionRange,
  palette = DARK_THEME
}: {
  line: TranscriptLine;
  selectionRange?: { startCol: number; endCol: number } | null;
  palette?: TuiThemePalette;
}): React.JSX.Element {
  if (line.kind === "spacer") {
    return <Text> </Text>;
  }

  const renderSegmentText = (
    textColor?: string,
    dim?: boolean
  ): React.JSX.Element => {
    const cursorEl =
      line.streaming && line.lastLine ? (
        <Text color={palette.accent}>▍</Text>
      ) : null;
    const durationEl =
      !line.streaming && line.lastLine && line.durationMs !== undefined ? (
        <Text dimColor> · ⏱ {formatElapsed(line.durationMs)}</Text>
      ) : null;
    if (
      selectionRange &&
      selectionRange.endCol > selectionRange.startCol &&
      line.text.length > 0
    ) {
      const start = Math.max(
        0,
        Math.min(line.text.length, selectionRange.startCol)
      );
      const end = Math.max(
        start,
        Math.min(line.text.length, selectionRange.endCol)
      );
      const before = line.text.slice(0, start);
      const selected = line.text.slice(start, end);
      const after = line.text.slice(end);
      return (
        <Text
          {...(textColor ? { color: textColor } : {})}
          {...(dim ? { dimColor: true } : {})}
          wrap="truncate-end"
        >
          {before}
          <Text
            backgroundColor={palette.selectionBg}
            color={palette.selectionFg}
          >
            {selected}
          </Text>
          {after}
          {cursorEl}
          {durationEl}
        </Text>
      );
    }

    if (line.spans && line.spans.length > 0) {
      const isHeading =
        line.variant === "heading1" ||
        line.variant === "heading2" ||
        line.variant === "heading3";
      const isCodeChrome =
        line.variant === "code-header" ||
        line.variant === "code-footer" ||
        line.variant === "hr";
      const isFolded = line.variant === "folded";
      const isQuote = line.variant === "blockquote";
      return (
        <Text
          {...(isHeading
            ? {
                color:
                  line.variant === "heading1"
                    ? palette.accent
                    : palette.accentSecondary,
                bold: true
              }
            : isFolded
              ? { color: palette.warning, dimColor: true }
              : isCodeChrome
                ? { dimColor: true }
                : textColor
                  ? { color: textColor }
                  : {})}
          {...(dim ? { dimColor: true } : {})}
          {...(isQuote ? { italic: true } : {})}
          wrap="truncate-end"
        >
          {line.spans.map((span, idx) => {
            if (span.style === "bold") {
              return (
                <Text key={idx} bold>
                  {span.text}
                </Text>
              );
            }
            if (span.style === "italic") {
              return (
                <Text key={idx} italic>
                  {span.text}
                </Text>
              );
            }
            if (span.style === "code") {
              return (
                <Text
                  key={idx}
                  color={palette.accentSecondary}
                  {...(line.variant === "code-line"
                    ? {}
                    : { backgroundColor: palette.userMessageBg })}
                >
                  {span.text}
                </Text>
              );
            }
            if (span.style === "link") {
              return (
                <Text key={idx} color={palette.accent} underline>
                  {span.text}
                </Text>
              );
            }
            if (span.style === "dim") {
              return (
                <Text key={idx} dimColor>
                  {span.text}
                </Text>
              );
            }
            return <Text key={idx}>{span.text}</Text>;
          })}
          {cursorEl}
          {durationEl}
        </Text>
      );
    }

    return (
      <Text
        {...(textColor ? { color: textColor } : {})}
        {...(dim ? { dimColor: true } : {})}
        wrap="truncate-end"
      >
        {line.text}
        {cursorEl}
        {durationEl}
      </Text>
    );
  };

  if (line.kind === "user") {
    return (
      <Box width="100%" paddingX={1} backgroundColor={palette.userMessageBg}>
        <Text color={palette.accent} bold>
          {line.firstLine ? "› " : "  "}
        </Text>
        {renderSegmentText(palette.userMessageFg)}
      </Box>
    );
  }

  const marker =
    line.kind === "planner"
      ? { icon: "◆ ", color: palette.plannerRole }
      : line.kind === "worker"
        ? { icon: "▸ ", color: palette.workerRole }
        : line.kind === "error"
          ? { icon: "✗ ", color: palette.errorRole }
          : { icon: "· ", color: palette.systemRole };

  return (
    <Box width="100%">
      <Text color={marker.color} bold={line.firstLine === true}>
        {line.firstLine ? marker.icon : "  "}
      </Text>
      {renderSegmentText(
        line.kind === "error" ? palette.errorRole : undefined,
        line.kind === "system"
      )}
    </Box>
  );
}

export function TranscriptScrollbar({
  totalLines,
  viewportLines,
  scrollOffset,
  palette
}: {
  totalLines: number;
  viewportLines: number;
  scrollOffset: number;
  palette: TuiThemePalette;
}): React.JSX.Element {
  const trackHeight = Math.max(1, viewportLines);
  const { thumbTop, thumbSize, scrollable } = computeScrollbarGeometry(
    totalLines,
    viewportLines,
    scrollOffset,
    trackHeight
  );
  return (
    <Box flexDirection="column" width={1} flexShrink={0} marginLeft={1}>
      {Array.from({ length: trackHeight }, (_, row) => {
        const inThumb =
          scrollable && row >= thumbTop && row < thumbTop + thumbSize;
        return (
          <Text
            key={row}
            color={inThumb ? palette.accent : palette.muted}
            bold={inThumb}
            dimColor={!inThumb}
          >
            {inThumb ? "┃" : "│"}
          </Text>
        );
      })}
    </Box>
  );
}

export function TaskRow({ task }: { task: TuiTask }): React.JSX.Element {
  const presentation = taskStatusPresentation(task.status);
  return (
    <Text wrap="truncate-middle">
      <Text color={presentation.color}>{presentation.icon}</Text>{" "}
      <Text dimColor>{task.id}</Text> {task.title}{" "}
      <Text dimColor>
        [{task.role}/{task.workspace}]
      </Text>
    </Text>
  );
}

export function WorkerRow({ worker }: { worker: TuiWorker }): React.JSX.Element {
  const presentation = taskStatusPresentation(worker.status);
  const output = oneLine(worker.recentOutput);
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text wrap="truncate-middle">
        <Text color={presentation.color}>{presentation.icon}</Text>{" "}
        <Text bold>{worker.taskId}</Text>{" "}
        <Text dimColor>
          {worker.role} · {worker.status}
        </Text>
      </Text>
      <Text dimColor wrap="truncate-middle">
        {output.length > 0 ? output : "waiting for output…"}
      </Text>
    </Box>
  );
}

export function ComposerView({
  composer,
  layout,
  showSoftwareCursor,
  placeholder = "Describe a goal…"
}: {
  composer: ComposerState;
  layout: ComposerLayout;
  showSoftwareCursor: boolean;
  placeholder?: string;
}): React.JSX.Element {
  if (composer.draft.length === 0) {
    if (!showSoftwareCursor) {
      return (
        <Text dimColor wrap="truncate-end">
          {placeholder}
        </Text>
      );
    }
    const firstChar = placeholder[0] ?? " ";
    const rest = placeholder.slice(1);
    return (
      <Text wrap="truncate-end">
        <Text inverse>{firstChar}</Text>
        <Text dimColor>{rest}</Text>
      </Text>
    );
  }

  return (
    <Box flexDirection="column">
      {layout.lines.map((line, rowIndex) => {
        if (!showSoftwareCursor || rowIndex !== layout.caretRow) {
          return (
            <Text key={rowIndex} wrap="truncate-end">
              {line.text.length > 0 ? line.text : " "}
            </Text>
          );
        }
        const before = line.text.slice(0, layout.caretIndexInLine);
        if (layout.caretGrapheme.length > 0) {
          const after = line.text.slice(
            layout.caretIndexInLine + layout.caretGrapheme.length
          );
          return (
            <Text key={rowIndex} wrap="truncate-end">
              {before}
              <Text inverse>{layout.caretGrapheme}</Text>
              {after}
            </Text>
          );
        }
        const after = line.text.slice(layout.caretIndexInLine);
        return (
          <Text key={rowIndex} wrap="truncate-end">
            {before}
            <Text inverse> </Text>
            {after}
          </Text>
        );
      })}
    </Box>
  );
}

export function buildTranscriptLines(
  transcript: TuiState["transcript"],
  wrapWidth: number,
  options: {
    foldLongOutput?: boolean;
    renderers?: readonly RendererContribution[];
  } = {}
): TranscriptLine[] {
  const lines: TranscriptLine[] = [];
  const userWidth = Math.max(12, wrapWidth - 4);
  const bodyWidth = Math.max(12, wrapWidth - 2);
  const renderers = options.renderers ?? [];

  const applyRenderers = (entry: TuiState["transcript"][number]): string => {
    if (renderers.length === 0) return entry.text;
    let text = entry.text;
    for (const renderer of renderers) {
      try {
        const input = {
          kind: entry.kind,
          text,
          ...(entry.taskId ? { taskId: entry.taskId } : {})
        };
        if (renderer.match(input)) {
          const transformed = renderer.render(input);
          if (typeof transformed === "string") {
            text = transformed;
          }
        }
      } catch {
        // Isolate renderer plugin errors so they never break transcript display.
      }
    }
    return text;
  };

  transcript.forEach((entry, entryIndex) => {
    if (entryIndex > 0) {
      lines.push({
        key: `${entry.id}:spacer`,
        kind: "spacer",
        text: ""
      });
    }
    const targetWidth = entry.kind === "user" ? userWidth : bodyWidth;
    const effectiveText = applyRenderers(entry);
    if (entry.kind === "planner" || entry.kind === "worker") {
      const rendered = renderMarkdownLines(effectiveText, {
        maxCols: targetWidth,
        foldLongOutput: options.foldLongOutput ?? true,
        isStreaming: entry.streaming === true
      });
      rendered.forEach((segment, lineIndex) => {
        lines.push({
          key: `${entry.id}:${lineIndex}`,
          kind: entry.kind,
          text: segment.text,
          spans: segment.spans,
          variant: segment.variant,
          firstLine: lineIndex === 0,
          lastLine: lineIndex === rendered.length - 1,
          softWrappedFromPrev: segment.softWrapped,
          ...(entry.streaming ? { streaming: true } : {}),
          ...(entry.taskId ? { taskId: entry.taskId } : {}),
          ...(entry.durationMs !== undefined
            ? { durationMs: entry.durationMs }
            : {})
        });
      });
      return;
    }
    const wrapped = wrapTextLines(effectiveText, targetWidth);
    wrapped.forEach((segment, lineIndex) => {
      lines.push({
        key: `${entry.id}:${lineIndex}`,
        kind: entry.kind,
        text: segment.text,
        firstLine: lineIndex === 0,
        lastLine: lineIndex === wrapped.length - 1,
        softWrappedFromPrev: segment.softWrapped,
        ...(entry.streaming ? { streaming: true } : {}),
        ...(entry.taskId ? { taskId: entry.taskId } : {}),
        ...(entry.durationMs !== undefined
          ? { durationMs: entry.durationMs }
          : {})
      });
    });
  });

  return lines;
}

export function computeComposerCaretOffset(
  prefixBeforeCursor: string,
  maxCols: number
): { colOffset: number; rowOffset: number } {
  const layout = layoutComposerLines(
    prefixBeforeCursor,
    prefixBeforeCursor.length,
    maxCols
  );
  return {
    colOffset: layout.caretCol,
    rowOffset: layout.caretRow
  };
}

export function getVisibleLines(
  lines: readonly TranscriptLine[],
  viewportLines: number,
  scrollOffset: number
): readonly TranscriptLine[] {
  if (lines.length <= viewportLines) return lines;
  const end = Math.max(0, lines.length - scrollOffset);
  const start = Math.max(0, end - viewportLines);
  return lines.slice(start, end);
}

export function formatElapsed(elapsedMs: number): string {
  const clamped = Math.max(0, elapsedMs);
  if (clamped < 10_000) {
    return `${(clamped / 1_000).toFixed(1)}s`;
  }
  const totalSeconds = Math.floor(clamped / 1_000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

export function describeActiveActor(state: TuiState): ActiveActorInfo | null {
  if (!state.busy) return null;
  const activeWorkers = state.workers.filter(
    (worker) => worker.status === "running" || worker.status === "assigned"
  );
  if (state.runStatus === "reviewing") {
    return {
      actor: "reviewer",
      roleLabel: "Reviewer",
      shortLabel: "Reviewer",
      detail: "reviewing…"
    };
  }
  if (state.runStatus === "executing" || activeWorkers.length > 0) {
    if (activeWorkers.length === 1) {
      const worker = activeWorkers[0]!;
      const taskLabel =
        worker.title && worker.title !== worker.taskId
          ? `${worker.title}`
          : worker.taskId;
      return {
        actor: "worker",
        roleLabel: `Worker (${worker.role})`,
        shortLabel: `Worker:${worker.role}`,
        detail: `working on ${taskLabel}…`
      };
    }
    if (activeWorkers.length > 1) {
      const roles = [...new Set(activeWorkers.map((w) => w.role))].join(", ");
      return {
        actor: "worker",
        roleLabel: `Workers (${activeWorkers.length} active)`,
        shortLabel: `${activeWorkers.length} Workers`,
        detail: `working (${roles})…`
      };
    }
    return {
      actor: "worker",
      roleLabel: "Worker",
      shortLabel: "Worker",
      detail: "starting…"
    };
  }
  const streaming = state.transcript.some((entry) => entry.streaming === true);
  if (state.runStatus === "integrating" || streaming) {
    return {
      actor: "planner",
      roleLabel: `Planner (${state.plannerHarness})`,
      shortLabel: "Planner",
      detail: "replying…"
    };
  }
  return {
    actor: "planner",
    roleLabel: `Planner (${state.plannerHarness})`,
    shortLabel: "Planner",
    detail: "thinking…"
  };
}
