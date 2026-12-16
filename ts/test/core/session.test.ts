import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  createSession,
  updateSession,
  getSessions,
  getLatestSession,
  searchSessions,
  type SessionRecord,
} from "../../src/core/session.js";

describe("session", () => {
  let cwd: string;

  before(() => {
    cwd = mkdtempSync(join(tmpdir(), "weave-test-session-"));
  });

  after(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  describe("createSession", () => {
    it("creates a session record", () => {
      const record = createSession(cwd, { session_id: "test-1", model: "gpt-4o" });
      assert.equal(record.session_id, "test-1");
      assert.equal(record.model, "gpt-4o");
      assert.ok(record.started_at);
    });
  });

  describe("getSessions", () => {
    it("returns created sessions", () => {
      createSession(cwd, { session_id: "test-2", model: "claude" });
      const sessions = getSessions(cwd);
      assert.ok(sessions.length >= 2);
      assert.ok(sessions.some((s) => s.session_id === "test-1"));
      assert.ok(sessions.some((s) => s.session_id === "test-2"));
    });
  });

  describe("updateSession", () => {
    it("updates session record", () => {
      const sessions = getSessions(cwd);
      const record = sessions.find((s) => s.session_id === "test-1");
      assert.ok(record);

      record.summary = "Test session summary";
      record.files_changed = ["src/main.ts"];
      updateSession(cwd, record);

      const updated = getSessions(cwd);
      const found = updated.find((s) => s.session_id === "test-1");
      assert.ok(found);
      assert.equal(found.summary, "Test session summary");
      assert.deepEqual(found.files_changed, ["src/main.ts"]);
    });
  });

  describe("getLatestSession", () => {
    it("returns the most recent session", () => {
      const latest = getLatestSession(cwd);
      assert.ok(latest);
      assert.equal(latest.session_id, "test-2");
    });
  });

  describe("searchSessions", () => {
    it("finds sessions by query", () => {
      const results = searchSessions(cwd, "Test session");
      assert.ok(results.length > 0);
    });

    it("returns empty for no matches", () => {
      const results = searchSessions(cwd, "xyznonexistent123");
      assert.equal(results.length, 0);
    });
  });

});
