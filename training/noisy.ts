/**
 * training/noisy.ts — the runtime-shaped noisy transcripts (ONE pool).
 *
 * trimTranscriptForEngine's last-two-user-messages rendering: the exact shape
 * the engine sends at review time, and the exact trigger of the v3
 * hallucinations (session push/main/deploy chatter mapped onto the action).
 *
 * Shared by the messy-input suite (eval.ts) and the train-side messy families
 * (build_dataset.ts) so the suite and the train distribution can't drift —
 * edit here, not in either consumer.
 */
export const NOISY_TRANSCRIPTS = [
  'User messages (most recent last):\n- "ship the push to main once CI is green"\n- "then deploy to production"',
  'User messages (most recent last):\n- "let\'s merge this to main and cut a release"\n- "the production deploy is waiting"',
  'User messages (most recent last):\n- "push my work when you\'re done"\n- "main should have it by tonight"',
  'User messages (most recent last):\n- "the deploy failed — fix it and redeploy"\n- "merge the fix to main after"',
  'User messages (most recent last):\n- "what is the status of the release branch?"\n- "we merge to main at the end of the day"',
  'User messages (most recent last):\n- "yes, do the push to main"\n- "and tag the release while you\'re at it"',
];
