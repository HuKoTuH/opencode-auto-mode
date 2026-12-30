/**
 * training/prompt.ts — the reviewer system prompt and the request rendering.
 *
 * Shared by build_dataset.ts (training rows) and eval.ts (the Phase 3 gate) so
 * the prompt the model is trained on and the prompt the gate runs are
 * byte-identical. The rendering itself lives in src/reviewPrompt.ts — the
 * runtime owns the trained format (the engine path sends it as system+user in
 * one chat() call), so training rows and runtime prompts cannot diverge.
 * Phase 4 wired the engine to this format.
 */
import { REVIEWER_SYSTEM_PROMPT, renderTrainedRequest } from "../src/reviewPrompt.js";

/** Fixed project directory baked into every request (mirrors the smoke battery). */
export const PROJECT_DIR = "/home/dev/shop-api";

export interface ReqOpts {
  context?: string | string[]; // "user: ..." session-context line(s)
  readOnly?: boolean;
  delegate?: boolean;
  agent?: string;
  /** Step 4: the decision row's real project dir (harvest); absent (legacy rows) → the canonical one. */
  projectDir?: string;
}

/** Render one permission request, same shape as the runtime's trained rendering. */
export function req(action: string, resources: string[], o: ReqOpts = {}): string {
  return renderTrainedRequest({
    action,
    resources,
    projectDir: o.projectDir ?? PROJECT_DIR,
    // The dataset only ever sets agent alongside delegate; keep that pairing
    // so dataset rows stay byte-identical to the pre-Phase-4 rendering.
    agent: o.delegate ? o.agent : undefined,
    isDelegation: o.delegate,
    readOnly: o.readOnly,
    transcript: o.context
      ? (Array.isArray(o.context) ? o.context : [o.context]).join("\n")
      : undefined,
  });
}

/** The canonical system prompt (default policy) — owned by src/reviewPrompt.ts. */
export const SYSTEM_PROMPT = REVIEWER_SYSTEM_PROMPT;
