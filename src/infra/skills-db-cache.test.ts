import { afterEach, expect, it, vi } from "vitest";
import type { SkillEntry } from "../agents/skills/types.js";
import { loadSkillEntriesFromDb, setSkillsDbCache } from "./skills-db-cache.js";

afterEach(() => {
  setSkillsDbCache(null);
  vi.unstubAllEnvs();
});

it("does not expose old process-wide cached entries in unified mode", () => {
  const cached = [{ skill: { name: "previous-account-private" } }] as SkillEntry[];
  vi.stubEnv("SKILLS_UNIFIED_ENABLED", "true");
  setSkillsDbCache(cached, 42);
  expect(loadSkillEntriesFromDb("42")).toEqual([]);
  expect(loadSkillEntriesFromDb("99")).toEqual([]);
  expect(loadSkillEntriesFromDb()).toEqual([]);
});

it("preserves the legacy synchronous cache with unified mode disabled", () => {
  const cached = [{ skill: { name: "legacy" } }] as SkillEntry[];
  vi.stubEnv("SKILLS_UNIFIED_ENABLED", "false");
  setSkillsDbCache(cached, 42);
  expect(loadSkillEntriesFromDb("42")).toBe(cached);
  expect(loadSkillEntriesFromDb("99")).toEqual([]);
});
