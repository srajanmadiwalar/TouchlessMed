export type PredictableAction =
  | "NEXT_IMAGE"
  | "PREVIOUS_IMAGE"
  | "RESET"
  | "ROTATE_LEFT"
  | "ROTATE_RIGHT";

export type LocalPrediction = {
  status: "learning" | "ready";
  action: PredictableAction | null;
  action_label: string | null;
  confidence: number;
  support: number;
  observations: number;
  based_on: PredictableAction | null;
  message: string;
};

const STORAGE_KEY = "touchlessmed.interaction-history.v1";
const HISTORY_LIMIT = 500;

const ACTION_LABELS: Record<PredictableAction, string> = {
  NEXT_IMAGE: "Next image",
  PREVIOUS_IMAGE: "Previous image",
  RESET: "Reset image view",
  ROTATE_LEFT: "Rotate left",
  ROTATE_RIGHT: "Rotate right",
};

const VALID_ACTIONS = new Set<PredictableAction>([
  "NEXT_IMAGE",
  "PREVIOUS_IMAGE",
  "RESET",
  "ROTATE_LEFT",
  "ROTATE_RIGHT",
]);

export function getActionHistory(): PredictableAction[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((value): value is PredictableAction =>
        typeof value === "string" && VALID_ACTIONS.has(value as PredictableAction),
      )
      .slice(-HISTORY_LIMIT);
  } catch {
    return [];
  }
}

export function appendAction(action: string): PredictableAction[] {
  if (!VALID_ACTIONS.has(action as PredictableAction)) {
    return getActionHistory();
  }

  const next = [...getActionHistory(), action as PredictableAction].slice(-HISTORY_LIMIT);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Local prediction remains available for the current session if storage is blocked.
  }
  return next;
}

export function predictNextAction(
  history: PredictableAction[] = getActionHistory(),
): LocalPrediction {
  if (history.length < 3) {
    return {
      status: "learning",
      action: null,
      action_label: null,
      confidence: 0,
      support: 0,
      observations: 0,
      based_on: history.at(-1) ?? null,
      message: "Learning from your interactions. Use the viewer controls to build a pattern history.",
    };
  }

  const previous = history[history.length - 1];
  const following: PredictableAction[] = [];

  for (let index = 0; index < history.length - 1; index += 1) {
    if (history[index] === previous) following.push(history[index + 1]);
  }

  if (following.length === 0) {
    return {
      status: "learning",
      action: null,
      action_label: null,
      confidence: 0,
      support: 0,
      observations: 0,
      based_on: previous,
      message: `Collecting examples of what usually follows ${ACTION_LABELS[previous]}.`,
    };
  }

  const counts = new Map<PredictableAction, number>();
  for (const action of following) counts.set(action, (counts.get(action) ?? 0) + 1);

  let bestAction: PredictableAction | null = null;
  let support = 0;
  for (const [action, count] of counts) {
    if (count > support) {
      bestAction = action;
      support = count;
    }
  }

  const observations = following.length;
  const confidence = observations > 0 ? support / observations : 0;
  if (!bestAction || observations < 2 || support < 2 || confidence < 0.55) {
    return {
      status: "learning",
      action: null,
      action_label: null,
      confidence,
      support,
      observations,
      based_on: previous,
      message: "Not enough repeated patterns yet. The system will keep learning locally.",
    };
  }

  return {
    status: "ready",
    action: bestAction,
    action_label: ACTION_LABELS[bestAction],
    confidence,
    support,
    observations,
    based_on: previous,
    message: "Suggested from your repeated local interaction patterns. Review before applying.",
  };
}

export function clearActionHistory(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage restrictions.
  }
}
