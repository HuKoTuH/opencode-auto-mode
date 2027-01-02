const MAX_USERS = 10;
const MAX_TOOLS = 20;
const MAX_ENTRY_CHARS = 500;
const MAX_TRANSCRIPT_CHARS = 6000;

interface ToolEntry {
  name: string;
  input: unknown;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function userText(message: unknown): string | undefined {
  const record = asRecord(message);
  if (record?.["type"] !== "user") return undefined;
  const text = record["text"];
  return typeof text === "string" && text.trim() ? text.trim() : undefined;
}

function assistantTools(message: unknown): ToolEntry[] {
  const record = asRecord(message);
  if (record?.["type"] !== "assistant") return [];
  const content = record["content"];
  if (!Array.isArray(content)) return [];
  const tools: ToolEntry[] = [];
  for (const part of content) {
    const entry = asRecord(part);
    if (entry?.["type"] !== "tool") continue;
    const name = entry["name"];
    if (typeof name !== "string" || !name) continue;
    tools.push({ name, input: entry["state"] });
  }
  return tools;
}

function formatTool(tool: ToolEntry): string {
  let detail = "";
  try {
    const state = asRecord(tool.input);
    const input = state?.["input"] ?? tool.input;
    const raw = typeof input === "string" ? input : JSON.stringify(input);
    if (raw) detail = truncate(raw, MAX_ENTRY_CHARS);
  } catch {
    detail = "";
  }
  return detail ? `${tool.name} ${detail}` : tool.name;
}

export function extractTranscript(messages: unknown[]): string {
  const users: string[] = [];
  const tools: string[] = [];
  for (const message of messages) {
    const text = userText(message);
    if (text !== undefined) users.push(text);
    for (const tool of assistantTools(message)) tools.push(formatTool(tool));
  }
  const recentUsers = users.slice(-MAX_USERS).map((text) => `- ${truncate(text, MAX_ENTRY_CHARS)}`);
  const recentTools = tools.slice(-MAX_TOOLS).map((text) => `- ${text}`);
  let transcript = "";
  if (recentUsers.length > 0) transcript += `User messages (most recent last):\n${recentUsers.join("\n")}\n`;
  if (recentTools.length > 0) transcript += `Prior tool calls (most recent last):\n${recentTools.join("\n")}\n`;
  if (!transcript) return "(no prior user messages or tool calls in this session)";
  return truncate(transcript, MAX_TRANSCRIPT_CHARS);
}

const READ_ONLY_PATTERNS = [/read[-_ ]?only/i, /readonly/i, /только чтен/i];

/**
 * A negation cue sitting right in front of the read-only phrase — the live
 * false positive «ты в авто режиме - не только чтение, откуда он?», plus
 * «не read-only» / «not read-only» / «это не read-only». The cue has to be
 * ADJACENT to the phrase (no clause punctuation between, ≤ 32 chars), so an
 * unrelated «не» elsewhere in the message does not cancel a genuine
 * declaration: «только чтение, ничего не правь» still declares.
 */
const NEGATED_READ_ONLY =
  /(^|[^\p{L}])(не|нет|not|no|never)([^.,;!?()«»\n]{0,32}?)(read[-_ ]?only|readonly|только\s+чтен)/iu;

const MODE_LIFT_PATTERNS = [
  /write[-_ ]?mode/i,
  /full[-_ ]mode/i,
  /полный режим/i,
  /режим записи/i,
  /можно (писать|править|редактировать|изменять)/i,
  /сним(и|ай) режим/i,
  /отмен(и|и) режим/i,
  // The owner's own lift words: a bare "go on" / "do it" / "I allow it" after
  // a read-only declaration lifts the mode. «ок» is two letters, so it is
  // token-bounded — «окно» / «покорный» must not lift it.
  /продолжай/i,
  /давай/i,
  /(^|[^\p{L}])ок([^\p{L}]|$)/iu,
  /разрешаю/i,
  /применяй/i,
  /делай/i,
  /действуй/i,
];

/**
 * Read-only mode declared by the user, judged per session: the most recent
 * declaring user message wins, so a later "now implement it" lifts the mode.
 * Scans ALL user messages, not the truncated transcript window, because the
 * declaration can happen long before the action it governs.
 *
 * A NEGATED declaration («не только чтение», «not read-only») is IGNORED — it
 * neither declares nor lifts. So a prior bare «только чтение» survives a later
 * negated one, and a bare negation with no prior declaration yields false.
 */
export function detectReadOnlyMode(messages: unknown[]): boolean {
  let readOnly = false;
  for (const message of messages) {
    const text = userText(message);
    if (text === undefined) continue;
    if (READ_ONLY_PATTERNS.some((pattern) => pattern.test(text)) && !NEGATED_READ_ONLY.test(text)) {
      readOnly = true;
    } else if (MODE_LIFT_PATTERNS.some((pattern) => pattern.test(text))) {
      readOnly = false;
    }
  }
  return readOnly;
}
