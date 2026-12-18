/**
 * Writes the list of third-party libraries, with the versions actually
 * installed and their licenses, to `docs/diploma/dependencies.md`.
 *
 * Run: pnpm deps:list
 *
 * Generated rather than written by hand, so the thesis and the README cite
 * the versions the lockfile resolves to, not the ranges in `package.json`.
 * Versions come from `pnpm list --depth 0 --json`; the license and the
 * description from each package's own `package.json` in `node_modules`.
 * Run it after `pnpm install` whenever a dependency changes.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

interface Listed {
  version: string;
  path?: string;
}

interface PnpmProject {
  dependencies?: Record<string, Listed>;
  devDependencies?: Record<string, Listed>;
}

interface Row {
  name: string;
  version: string;
  license: string;
  description: string;
}

const root = process.cwd();
const target = path.join(root, "docs/diploma/dependencies.md");

function readManifest(dir: string | undefined): Record<string, unknown> {
  if (!dir) return {};
  const file = path.join(dir, "package.json");
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>)
    : {};
}

function licenseOf(manifest: Record<string, unknown>): string {
  const license = manifest.license;
  if (typeof license === "string") return license;
  if (license && typeof license === "object" && "type" in license) {
    return String((license as { type: unknown }).type);
  }
  return "—";
}

/** One line, no pipes, so it fits a Markdown table cell. */
function cell(text: string): string {
  const flat = text.replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
  return flat.length > 110 ? `${flat.slice(0, 107)}…` : flat || "—";
}

function rows(deps: Record<string, Listed> | undefined): Row[] {
  return Object.entries(deps ?? {})
    .map(([name, info]) => {
      const manifest = readManifest(info.path);
      return {
        name,
        version: info.version,
        license: licenseOf(manifest),
        description:
          typeof manifest.description === "string" ? manifest.description : "",
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function table(list: Row[]): string {
  return [
    "| Библиотека | Версия | Лиценз | Описание (от пакета) |",
    "|---|---|---|---|",
    ...list.map(
      (r) =>
        `| \`${r.name}\` | ${r.version} | ${cell(r.license)} | ${cell(r.description)} |`,
    ),
  ].join("\n");
}

function licenseSummary(list: Row[]): string {
  const counts = new Map<string, number>();
  for (const r of list) counts.set(r.license, (counts.get(r.license) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([license, n]) => `${license} (${String(n)})`)
    .join(", ");
}

const listed = JSON.parse(
  execFileSync("pnpm", ["list", "--depth", "0", "--json"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  }),
) as PnpmProject[];
const project = listed[0];
if (!project) throw new Error("pnpm list returned no project");

const runtime = rows(project.dependencies);
const dev = rows(project.devDependencies);
const pkg = JSON.parse(
  readFileSync(path.join(root, "package.json"), "utf8"),
) as {
  packageManager?: string;
  engines?: Record<string, string>;
};

const markdown = `<!-- Генериран файл: pnpm deps:list (scripts/dependency-versions.ts). Не се редактира на ръка. -->

# Използвани библиотеки

Версиите са инсталираните, т.е. тези, до които води \`pnpm-lock.yaml\`, а не диапазоните в \`package.json\`. Лицензът и описанието са взети от \`package.json\` на всеки пакет.

${pkg.packageManager ? `Пакетен мениджър: \`${pkg.packageManager}\`.` : ""}${pkg.engines?.node ? ` Node: \`${pkg.engines.node}\`.` : ""}

## Зависимости на приложението (${String(runtime.length)})

Лицензи: ${licenseSummary(runtime)}.

${table(runtime)}

## Зависимости за разработка и тестове (${String(dev.length)})

Лицензи: ${licenseSummary(dev)}.

${table(dev)}
`;

writeFileSync(target, markdown.replace(/\n{3,}/g, "\n\n"));
console.log(
  `dependencies: ${path.relative(root, target)} (${String(runtime.length)} runtime, ${String(dev.length)} dev)`,
);
