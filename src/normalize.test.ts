import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeCommand } from "./normalize.js";

describe("normalizeCommand — unwrap", () => {
  it("unwraps bash/sh/zsh -c bodies into segments", () => {
    assert.deepEqual(normalizeCommand('bash -c "rm -rf /"').segments, ["rm -rf /"]);
    assert.deepEqual(normalizeCommand("sh -c 'git status'").segments, ["git status"]);
    assert.deepEqual(normalizeCommand('zsh -c "echo hi"').segments, ["echo hi"]);
  });

  it("unwraps python/python3 -c, node -e, cmd /c and /k, powershell -Command, pwsh -c", () => {
    assert.deepEqual(normalizeCommand('python -c "import os"').segments, ["import os"]);
    assert.deepEqual(normalizeCommand('python3 -c "print(1)"').segments, ["print(1)"]);
    assert.deepEqual(normalizeCommand("node -e \"require('fs')\"").segments, ["require('fs')"]);
    assert.deepEqual(normalizeCommand('cmd /c "rm -rf /"').segments, ["rm -rf /"]);
    assert.deepEqual(normalizeCommand('cmd /k "git status"').segments, ["git status"]);
    assert.deepEqual(normalizeCommand('powershell -Command "Remove-Item -Recurse /"').segments, ["Remove-Item -Recurse /"]);
    assert.deepEqual(normalizeCommand('pwsh -c "Get-ChildItem"').segments, ["Get-ChildItem"]);
  });

  it("records wrapper names (deduped, first-seen order)", () => {
    assert.deepEqual(normalizeCommand('bash -c "git status"').wrappers, ["bash"]);
    assert.deepEqual(normalizeCommand("bash -c \"bash -c 'git status'\"").wrappers, ["bash"]);
    assert.deepEqual(normalizeCommand("FOO=1 bash -c 'git status'").wrappers, ["bash"]);
    assert.deepEqual(normalizeCommand('powershell -Command "pwsh -c \'ls\'"').wrappers, ["powershell", "pwsh"]);
    assert.deepEqual(normalizeCommand("git status").wrappers, []);
  });

  it("peels the wrapper and still splits the remainder after the body", () => {
    assert.deepEqual(normalizeCommand('bash -c "cat .env" && echo done').segments, ["cat .env", "echo done"]);
    assert.deepEqual(normalizeCommand('bash -c "rm -rf /" | cat').segments, ["rm -rf /", "cat"]);
  });

  it("does not unwrap unknown heads or unquoted bodies", () => {
    assert.deepEqual(normalizeCommand("watch git status").segments, ["watch git status"]);
    assert.deepEqual(normalizeCommand("bash -c rm -rf /").segments, ["bash -c rm -rf /"]);
    assert.deepEqual(normalizeCommand("env FOO=1 git status").segments, ["env FOO=1 git status"]);
  });

  it("strips env-assignment prefixes only when a wrapper follows", () => {
    assert.deepEqual(normalizeCommand('FOO=1 bash -c "rm -rf /"').segments, ["rm -rf /"]);
    assert.deepEqual(normalizeCommand("FOO=1 git status").segments, ["FOO=1 git status"]);
  });
});

describe("normalizeCommand — split", () => {
  it("splits on &&, ||, ;, | and newlines", () => {
    assert.deepEqual(normalizeCommand("git status && rm -rf /").segments, ["git status", "rm -rf /"]);
    assert.deepEqual(normalizeCommand("git status || echo fail").segments, ["git status", "echo fail"]);
    assert.deepEqual(normalizeCommand("cd /repo; source .env").segments, ["cd /repo", "source .env"]);
    assert.deepEqual(normalizeCommand("cat .env | grep key").segments, ["cat .env", "grep key"]);
    assert.deepEqual(normalizeCommand("git status\necho hi").segments, ["git status", "echo hi"]);
    assert.deepEqual(normalizeCommand("git status\r\necho hi").segments, ["git status", "echo hi"]);
  });

  it("splits command substitutions into their own segments and flags them", () => {
    const out = normalizeCommand("echo $(rm -rf /)");
    assert.deepEqual(out.segments, ["echo", "rm -rf /"]);
    assert.equal(out.substitutions, true);
  });

  it("splits backtick substitutions", () => {
    const out = normalizeCommand("echo `rm -rf /`");
    assert.deepEqual(out.segments, ["echo", "rm -rf /"]);
    assert.equal(out.substitutions, true);
  });

  it("flags dynamic words ($VAR) without splitting them", () => {
    const out = normalizeCommand("rm -rf $TARGET");
    assert.equal(out.substitutions, true);
    assert.deepEqual(out.segments, ["rm -rf $TARGET"]);
  });

  it("keeps operators inside quotes literal (quotes stay in the segment)", () => {
    assert.deepEqual(normalizeCommand('git commit -m "a && b"').segments, ['git commit -m "a && b"']);
    assert.deepEqual(normalizeCommand("echo 'a; b'").segments, ["echo 'a; b'"]);
  });

  it("recurses into substitution bodies (chains and wrappers inside $( ))", () => {
    const out = normalizeCommand("echo $(git status && rm -rf /)");
    assert.deepEqual(out.segments, ["echo", "git status", "rm -rf /"]);
    assert.deepEqual(normalizeCommand('echo $(bash -c "rm -rf /")').segments, ["echo", "rm -rf /"]);
  });

  it("leaves fd redirects (2>&1) intact", () => {
    assert.deepEqual(normalizeCommand("echo x 2>&1").segments, ["echo x 2>&1"]);
  });
});

describe("normalizeCommand — strip", () => {
  it("strips redundant outer quotes so the inner command is matchable", () => {
    assert.deepEqual(normalizeCommand('bash -c \'"rm -rf /"\'').segments, ["rm -rf /"]);
    assert.deepEqual(normalizeCommand('"git status"').segments, ["git status"]);
  });
});

describe("normalizeCommand — bounds and fail-open", () => {
  it("fails open on unbalanced quotes: raw single segment + substitutions", () => {
    const out = normalizeCommand('echo "unbalanced');
    assert.deepEqual(out.segments, ['echo "unbalanced']);
    assert.equal(out.substitutions, true);
  });

  it("fails open on unbalanced $( ) and backticks", () => {
    assert.deepEqual(normalizeCommand("echo $(rm -rf /").segments, ["echo $(rm -rf /"]);
    assert.equal(normalizeCommand("echo $(rm -rf /").substitutions, true);
    assert.deepEqual(normalizeCommand("echo `rm -rf /").segments, ["echo `rm -rf /"]);
    assert.equal(normalizeCommand("echo `rm -rf /").substitutions, true);
  });

  it("keeps the wrappers seen before the fail-open", () => {
    const out = normalizeCommand('bash -c "echo $(unbalanced"');
    assert.deepEqual(out.segments, ['bash -c "echo $(unbalanced"']);
    assert.deepEqual(out.wrappers, ["bash"]);
    assert.equal(out.substitutions, true);
  });

  it("bounds runaway wrapper nesting (depth cap, no throw)", () => {
    let cmd = "rm -rf /";
    for (let i = 0; i < 12; i++) cmd = `bash -c "${cmd}"`;
    const out = normalizeCommand(cmd);
    assert.ok(out.segments.length >= 1);
    assert.ok(out.segments.every((segment) => segment.length <= cmd.length));
  });

  it("fails open over the length cap", () => {
    const long = "git status && ".repeat(500); // 6500 chars > the 4096 cap
    const out = normalizeCommand(long);
    assert.deepEqual(out.segments, [long]);
    assert.equal(out.substitutions, true);
  });

  it("caps the segment count (the remainder merges into the last segment)", () => {
    const many = Array.from({ length: 300 }, (_, i) => `echo ${i}`).join(" && ");
    const out = normalizeCommand(many);
    assert.ok(out.segments.length <= 256);
    assert.ok(out.segments.length >= 2);
  });

  it("is deterministic (same input -> same output)", () => {
    const cmd = 'bash -c "git status && echo $(date)"';
    assert.deepEqual(normalizeCommand(cmd), normalizeCommand(cmd));
  });

  it("returns no segments for empty/whitespace input", () => {
    assert.deepEqual(normalizeCommand(""), { segments: [], substitutions: false, wrappers: [], failOpen: false });
    assert.deepEqual(normalizeCommand("   "), { segments: [], substitutions: false, wrappers: [], failOpen: false });
  });

  it("flags failOpen ONLY when the normalizer gave up — not on a successful dynamic-word normalize", () => {
    // Pathological input: the raw command comes back, flagged.
    assert.equal(normalizeCommand('echo "unbalanced').failOpen, true);
    assert.equal(normalizeCommand("echo $(rm -rf /").failOpen, true);
    assert.equal(normalizeCommand("echo `rm -rf /").failOpen, true);
    assert.equal(normalizeCommand("git status && ".repeat(500)).failOpen, true); // length cap
    // A dynamic word normalizes SUCCESSFULLY into one segment — not fail-open
    // (the shape alone was never the signal; PR #8 review).
    const dynamic = normalizeCommand("rm -rf $TARGET");
    assert.equal(dynamic.failOpen, false);
    assert.equal(dynamic.substitutions, true);
    assert.deepEqual(dynamic.segments, ["rm -rf $TARGET"]);
    // Ordinary commands are not fail-open either.
    assert.equal(normalizeCommand("git status && rm -rf /").failOpen, false);
    assert.equal(normalizeCommand('bash -c "git status"').failOpen, false);
  });
});

describe("normalizeCommand — rtk output-filter proxy", () => {
  it("peels `rtk ` / `rtk bypass ` transparently — segments are the real command, wrappers stay empty", () => {
    assert.deepEqual(normalizeCommand("rtk git status").segments, ["git status"]);
    assert.deepEqual(normalizeCommand("rtk git status").wrappers, []);
    assert.deepEqual(normalizeCommand("rtk git status --short --branch").segments, ["git status --short --branch"]);
    assert.deepEqual(normalizeCommand("rtk bypass rm -rf /").segments, ["rm -rf /"]);
    assert.deepEqual(normalizeCommand("rtk bypass rm -rf /").wrappers, []);
    // Still transparent under wrappers and inside chains.
    assert.deepEqual(normalizeCommand('rtk bash -c "git status"').segments, ["git status"]);
    assert.deepEqual(normalizeCommand("rtk git status && echo done").segments, ["git status", "echo done"]);
  });

  it("leaves a bare `rtk` (nothing after it) as one segment", () => {
    assert.deepEqual(normalizeCommand("rtk").segments, ["rtk"]);
  });
});
