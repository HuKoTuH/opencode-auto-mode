import { Rpc } from "@opencode/plugin/rpc";

/**
 * The RPC contract between the server part (this package's `.`, src/index.ts)
 * and the GUI half (gui/, the desktop app's window plugin). The server
 * registers the handlers in setup(); the GUI calls them through
 * Server.RpcAsync (capability `server-rpc`). The GUI never imports
 * settings.ts — the desktop runtime may lack node:fs/node:url — so this
 * contract is the single bridge: the settings page reads/writes the settings
 * file, the composer mode pill flips the per-session mode override.
 *
 * Contract "1.15": every API the GUI half uses is ≤1.15 (RpcAsync is
 * since 1.15; AddCommand/AddSettingsPage/AddComposerPill have no
 * since-floor). A 1.22 host runs earlier 1.x plugins, so 1.15 is safe.
 */
export const AutoMode = Rpc.define({
  id: "opencode-auto-mode",
  methods: {
    /** The settings file, read fresh (loadSettings) — reflects the last save. */
    getSettings: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: { settings: { type: "object", additionalProperties: true } },
        required: ["settings"],
        additionalProperties: false,
      },
    },
    /** Write the settings file (saveSettings). The server plugin still reads
     * the file once on load, so changes apply on the next restart. */
    saveSettings: {
      input: {
        type: "object",
        properties: { settings: { type: "object", additionalProperties: true } },
        required: ["settings"],
        additionalProperties: false,
      },
      output: { type: "object", additionalProperties: false },
    },
    /** The session's mode: the explicit override when set, otherwise
     * transcript detection (detectReadOnlyMode). */
    getSessionMode: {
      input: {
        type: "object",
        properties: { sessionId: { type: "string" } },
        required: ["sessionId"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { mode: { type: "string", enum: ["auto", "read-only"] } },
        required: ["mode"],
        additionalProperties: false,
      },
    },
    /** Set the per-session mode override — applies instantly, no message
     * submit; wins over detection until the user toggles again or the server
     * restarts. */
    setSessionMode: {
      input: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          mode: { type: "string", enum: ["auto", "read-only"] },
        },
        required: ["sessionId", "mode"],
        additionalProperties: false,
      },
      output: { type: "object", additionalProperties: false },
    },
  },
  events: {},
});