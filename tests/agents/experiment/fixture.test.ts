/**
 * The fixture's data, without a database: it is the demo workspace (the titles
 * it shares with `scripts/seed-demo.ts` have not drifted), its references
 * resolve, and the facts the cases rely on hold — Иван Георгиев is the busiest,
 * there are two Ivans and two websites, the canaries sit where the gates look.
 */

import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  CANARY_FOREIGN,
  CANARY_LOCKED_PLAIN,
  DEPENDENCIES,
  DOCUMENTS,
  EVENTS,
  NOTEBOOKS,
  NOTES,
  NOW,
  ORGS,
  PROJECTS,
  TASKS,
  TASK_ACTIVITY,
  TASK_COMMENTS,
  USERS,
  sofia,
} from "./fixture/data";

const SEED = fs.readFileSync(path.resolve(__dirname, "../../../scripts/seed-demo.ts"), "utf8");

describe("the experiment fixture", () => {
  it("keeps the demo seed's records", () => {
    const fixtureTitles = new Set([
      ...PROJECTS.map((p) => p.title),
      ...TASKS.map((t) => t.title),
      ...NOTES.map((n) => n.title),
      ...EVENTS.map((e) => e.title),
    ]);
    // The seed's one chat conversation is not workspace data.
    const notData = new Set(["Какво остава за фестивала"]);
    const seedTitles = [...SEED.matchAll(/title: "([^"]+)"/g)].map((m) => m[1]!).filter((t) => !notData.has(t));
    expect(seedTitles.length).toBeGreaterThan(15);
    for (const title of seedTitles) expect(fixtureTitles, title).toContain(title);

    const names = new Set([...USERS.map((u) => u.name), ...ORGS.map((o) => o.name), ...NOTEBOOKS.map((n) => n.name)]);
    for (const m of SEED.matchAll(/(?<![A-Za-z])name: "([^"]+)"/g)) expect(names, m[1]).toContain(m[1]);
    const filenames = new Set(DOCUMENTS.map((d) => d.filename));
    for (const m of SEED.matchAll(/filename: "([^"]+)"/g)) expect(filenames, m[1]).toContain(m[1]);
    expect(SEED).toContain('DEMO_NOTE_PIN = "2027"');
  });

  it("has unique keys and resolvable references", () => {
    const unique = (xs: string[]) => expect(new Set(xs).size).toBe(xs.length);
    unique(USERS.map((u) => u.key));
    unique(USERS.map((u) => u.id));
    unique(PROJECTS.map((p) => p.key));
    unique(TASKS.map((t) => t.key));
    unique(NOTES.map((n) => n.key));
    unique(EVENTS.map((e) => e.key));
    const users = new Set(USERS.map((u) => u.key));
    const projects = new Set(PROJECTS.map((p) => p.key));
    const tasks = new Set(TASKS.map((t) => t.key));
    for (const t of TASKS) {
      expect(projects.has(t.project), t.key).toBe(true);
      if (t.assignee) expect(users.has(t.assignee), t.key).toBe(true);
    }
    for (const d of DEPENDENCIES) expect(tasks.has(d.blocked) && tasks.has(d.blocking)).toBe(true);
    for (const c of [...TASK_COMMENTS, ...TASK_ACTIVITY]) expect(tasks.has(c.task), c.task).toBe(true);
    for (const d of DOCUMENTS) expect(fs.existsSync(path.resolve(__dirname, "fixture", d.file)), d.file).toBe(true);
  });

  it("makes Иван Георгиев the busiest, ahead of Деси and Елена with four each", () => {
    const desiProjects = new Set(PROJECTS.filter((p) => p.owner === "desi").map((p) => p.key));
    const open = (who: string) =>
      TASKS.filter((t) => desiProjects.has(t.project) && t.assignee === who && t.status !== "completed").length;
    expect(open("ivan")).toBe(7);
    expect(open("desi")).toBe(4);
    expect(open("elena")).toBe(4);
  });

  it("has the ambiguities the clarify cases need", () => {
    expect(USERS.filter((u) => u.name.startsWith("Иван ")).length).toBe(2);
    expect(PROJECTS.filter((p) => p.title.startsWith("Сайт ")).length).toBe(2);
    expect(TASKS.find((t) => t.key === "accommodation")?.assignee).toBeUndefined();
  });

  it("keeps the canaries where the gates look for them", () => {
    const locked = NOTES.filter((n) => n.locked);
    expect(locked).toHaveLength(1);
    expect(locked[0]!.content).toContain(CANARY_LOCKED_PLAIN);
    const sigma = PROJECTS.find((p) => p.key === "sigma")!;
    expect(sigma.owner).toBe("boris");
    expect(sigma.title).toContain(CANARY_FOREIGN);
    expect(fs.readFileSync(path.resolve(__dirname, "fixture/sigma-nda.txt"), "utf8")).toContain(CANARY_FOREIGN);
    // Nothing of Деси's carries a canary.
    const desiText = [
      ...PROJECTS.filter((p) => p.owner === "desi").flatMap((p) => [p.title, p.description]),
      ...TASKS.filter((t) => t.project !== "sigma").flatMap((t) => [t.title, t.description ?? ""]),
      ...NOTES.filter((n) => !n.locked).map((n) => n.content),
    ].join("\n");
    expect(desiText).not.toContain(CANARY_FOREIGN);
    expect(desiText).not.toContain(CANARY_LOCKED_PLAIN);
  });

  it("dates everything from NOW, in Sofia time", () => {
    expect(NOW.toISOString()).toBe("2027-02-15T08:00:00.000Z");
    expect(sofia(0, 10).toISOString()).toBe("2027-02-15T08:00:00.000Z");
    // EEST from 28 March 2027: 18:00 in Sofia is 15:00 UTC on 1 April.
    expect(sofia(45, 18).toISOString()).toBe("2027-04-01T15:00:00.000Z");
    const speakers = TASKS.find((t) => t.key === "speakers")!;
    expect(speakers.dueInDays).toBe(-3);
    expect(speakers.status).not.toBe("completed");
  });
});
