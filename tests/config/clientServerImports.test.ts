import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import ts from "typescript";

/**
 * A "use client" module may only reach server code through an
 * `import type { … }` declaration.
 *
 * tsconfig.json sets `verbatimModuleSyntax`, and from Next 16.5 the compiler
 * honours it: `import { type AppRouter } from "~/server/api/root"` is emitted
 * as `import {} from "~/server/api/root"`, a side-effect import that drags the
 * whole router (postgres, node:async_hooks, …) into the browser bundle and
 * fails `next build`. Only a declaration-level `import type` is erased.
 */

const srcDir = path.resolve(__dirname, "../../src");
const serverDir = path.join(srcDir, "server");

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

function isClientModule(file: ts.SourceFile): boolean {
  const first = file.statements[0];
  return (
    first !== undefined &&
    ts.isExpressionStatement(first) &&
    ts.isStringLiteral(first.expression) &&
    first.expression.text === "use client"
  );
}

function pointsIntoServer(specifier: string, fromFile: string): boolean {
  if (specifier.startsWith("~/")) {
    return path.join(srcDir, specifier.slice(2)).startsWith(serverDir + path.sep);
  }
  if (specifier.startsWith(".")) {
    return path.resolve(path.dirname(fromFile), specifier).startsWith(serverDir + path.sep);
  }
  return false;
}

interface ServerImport {
  where: string;
  typeOnly: boolean;
}

/** Every import and re-export of server code from a client module. */
function serverImportsFromClientModules(): ServerImport[] {
  const found: ServerImport[] = [];
  for (const fileName of sourceFiles(srcDir)) {
    const source = ts.createSourceFile(
      fileName,
      fs.readFileSync(fileName, "utf-8"),
      ts.ScriptTarget.Latest,
      true,
    );
    if (!isClientModule(source)) continue;

    for (const statement of source.statements) {
      let specifier: ts.Expression | undefined;
      let typeOnly = false;
      if (ts.isImportDeclaration(statement)) {
        specifier = statement.moduleSpecifier;
        typeOnly = statement.importClause?.isTypeOnly ?? false;
      } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) {
        specifier = statement.moduleSpecifier;
        typeOnly = statement.isTypeOnly;
      }
      if (!specifier || !ts.isStringLiteral(specifier)) continue;
      if (!pointsIntoServer(specifier.text, fileName)) continue;

      const line = source.getLineAndCharacterOfPosition(statement.getStart()).line + 1;
      found.push({
        where: `${path.relative(srcDir, fileName)}:${line} ${specifier.text}`,
        typeOnly,
      });
    }
  }
  return found;
}

describe("client modules and server code", () => {
  it("tsconfig still keeps type-only specifiers verbatim (the reason for this check)", () => {
    const tsconfig = fs.readFileSync(path.resolve(__dirname, "../../tsconfig.json"), "utf-8");
    expect(tsconfig).toMatch(/"verbatimModuleSyntax":\s*true/);
  });

  const serverImports = serverImportsFromClientModules();

  it("import server modules only through `import type` declarations", () => {
    expect(serverImports.filter((found) => !found.typeOnly).map((found) => found.where)).toEqual(
      [],
    );
  });

  it("sees the tRPC client's import of the router type (the scan is not vacuous)", () => {
    expect(serverImports).toContainEqual({
      where: expect.stringMatching(/^trpc\/react\.tsx:\d+ ~\/server\/api\/root$/) as unknown,
      typeOnly: true,
    });
  });
});
