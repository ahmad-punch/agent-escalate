export type Risk = "low" | "medium" | "high";

/** A question needs a choice; an approval covers one exact tool call. */
export type EscalationKind = "question" | "approval";
export type EscalationStatus = "open" | "answered" | "cancelled";

export interface Escalation {
  id: number;
  project: string;
  sessionId: string | null;
  loopRunId: number | null;
  kind: EscalationKind;
  question: string;
  options: string[];
  recommended: string | null;
  risk: Risk;
  context: string | null;
  /** Approvals only: the tool, a hash of its exact input, and a redacted preview. */
  actionTool: string | null;
  actionHash: string | null;
  actionPreview: string | null;
  status: EscalationStatus;
  answer: string | null;
  note: string | null;
  createdAt: string;
  answeredAt: string | null;
  /** When the answer reached the agent. For an approval, when it was spent. */
  usedAt: string | null;
}

/** A human answer kept for reuse. */
export interface Decision {
  id: number;
  project: string;
  question: string;
  questionKey: string;
  answer: string;
  note: string | null;
  risk: Risk;
  escalationId: number | null;
  createdAt: string;
  retiredAt: string | null;
}

/** A standing instruction. A null project applies everywhere. */
export interface Instruction {
  id: number;
  project: string | null;
  text: string;
  createdAt: string;
  retiredAt: string | null;
}

export type LoopStatus = "running" | "waiting" | "done" | "stopped" | "failed";

export interface LoopRun {
  id: number;
  name: string;
  project: string;
  /** The checkout the agent runs in; differs from the project inside a worktree. */
  directory: string;
  configPath: string;
  sessionId: string | null;
  status: LoopStatus;
  iteration: number;
  startedAt: string;
  updatedAt: string;
  stopReason: string | null;
}
