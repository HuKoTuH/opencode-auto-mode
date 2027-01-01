import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { detectReadOnlyMode } from "./transcript.js";

const user = (text: string) => ({ type: "user", text });

describe("detectReadOnlyMode", () => {
  it("is off when the user never declared a mode", () => {
    assert.equal(detectReadOnlyMode([user("fix the hero layout")]), false);
  });

  it("turns on for an English read-only declaration", () => {
    assert.equal(detectReadOnlyMode([user("enter read-only mode and investigate")]), true);
  });

  it("turns on for a Russian read-only declaration", () => {
    assert.equal(detectReadOnlyMode([user("в режиме только чтения посмотри, что ломается")]), true);
    assert.equal(detectReadOnlyMode([user("только чтение, ничего не правь")]), true);
  });

  it("is lifted by a later write-mode declaration", () => {
    assert.equal(detectReadOnlyMode([user("read-only please"), user("now implement the fix")]), true);
    assert.equal(
      detectReadOnlyMode([user("read-only please"), user("write mode: go ahead and edit")]),
      false,
    );
  });

  it("is lifted by an explicit mode cancellation in Russian", () => {
    assert.equal(detectReadOnlyMode([user("только чтение"), user("сними режим, правь файлы")]), false);
  });

  it("lets the most recent declaration win regardless of order of phrases", () => {
    assert.equal(
      detectReadOnlyMode([user("read-only"), user("можно править"), user("read-only again")]),
      true,
    );
  });

  it("ignores non-user messages", () => {
    assert.equal(detectReadOnlyMode([{ type: "assistant", content: [] }, user("ok")]), false);
  });

  it("stays on when later messages neither declare nor lift", () => {
    assert.equal(detectReadOnlyMode([user("read-only"), user("any further result?")]), true);
  });

  it("is lifted by the owner's own Russian lift words", () => {
    for (const lift of ["продолжай", "давай", "ок", "разрешаю", "применяй", "делай", "действуй"]) {
      assert.equal(detectReadOnlyMode([user("только чтение"), user(lift)]), false, lift);
    }
    // Punctuation around the word does not hide it.
    assert.equal(detectReadOnlyMode([user("только чтение"), user("ок, начинай")]), false);
  });

  it("«ок» is token-bounded — a word CONTAINING it does not lift the mode", () => {
    assert.equal(detectReadOnlyMode([user("только чтение"), user("посмотри, что за окном")]), true);
    assert.equal(detectReadOnlyMode([user("read-only"), user("покорный ответ, но прав не даю")]), true);
  });

  it("a NEGATED declaration is ignored — «не только чтение» does not turn the mode on", () => {
    // The live false positive: the owner's message carries «только чтение» as
    // a substring of a NEGATION, and the session was logged read-only while
    // the pill showed auto. A negated declaration neither declares nor lifts.
    assert.equal(detectReadOnlyMode([user("ты в авто режиме - не только чтение, откуда он?")]), false);
    assert.equal(detectReadOnlyMode([user("не только чтение")]), false);
  });

  it("a negated declaration is ignored in English and mixed too — «not read-only»", () => {
    assert.equal(detectReadOnlyMode([user("not read-only")]), false);
    assert.equal(detectReadOnlyMode([user("это не read-only")]), false);
    assert.equal(detectReadOnlyMode([user("never read-only, thanks")]), false);
  });

  it("a negation AFTER a bare declaration is ignored — the prior declaration survives", () => {
    assert.equal(detectReadOnlyMode([user("только чтение"), user("не только чтение")]), true);
    assert.equal(detectReadOnlyMode([user("read-only"), user("not read-only though")]), true);
  });

  it("a negation in ANOTHER clause does not cancel the declaration", () => {
    // The cue must sit next to the read-only phrase: «ничего не правь» negates
    // «правь», not the «только чтение» that precedes it.
    assert.equal(detectReadOnlyMode([user("только чтение, ничего не правь")]), true);
  });

  it("returns false for an empty message list", () => {
    assert.equal(detectReadOnlyMode([]), false);
  });
});