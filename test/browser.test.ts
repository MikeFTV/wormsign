import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { checkTarget, scan, scanRepository } from "../src/browser.js";

const BROWSER_ENTRY = "browser";
const IMPORTED_MODULE = /^(?:import|export) (?!type )[^;]*? from "([^"]+)";/gmu;
const LOCAL_PREFIX = "./";

/** Reads the name of the module that one import or export statement loads. */
function readModuleName(match: RegExpMatchArray): string {
  return match[1] ?? "";
}

/** Lists the modules that a source file of the package loads. */
function listImports(moduleName: string): string[] {
  const source = readFileSync(`src/${moduleName}.ts`, "utf8");
  return [...source.matchAll(IMPORTED_MODULE)].map(readModuleName);
}

/** Collects every module outside the package that a source file reaches, directly or not. */
function collectOutsideModules(moduleName: string, seen: Set<string>): string[] {
  if (seen.has(moduleName)) {
    return [];
  }
  seen.add(moduleName);
  /** Follows one import: a file of the package is read in turn, any other module is reported. */
  function follow(imported: string): string[] {
    if (!imported.startsWith(LOCAL_PREFIX)) {
      return [imported];
    }
    return collectOutsideModules(imported.slice(LOCAL_PREFIX.length, -".js".length), seen);
  }
  return listImports(moduleName).flatMap(follow);
}

/** Checks that the browser entry loads nothing outside the package, so that a bundler can build it for a page. */
function loadsNoOutsideModule(): void {
  expect(collectOutsideModules(BROWSER_ENTRY, new Set<string>())).toEqual([]);
}

/** Checks that the browser entry offers the functions that read GitHub. */
function offersTheApiScan(): void {
  expect([checkTarget, scan, scanRepository].map(readType)).toEqual(["function", "function", "function"]);
}

/** Returns the type of a value. */
function readType(value: unknown): string {
  return typeof value;
}

it("browser entry loads no module outside the package", loadsNoOutsideModule);
it("browser entry offers the scan through the API", offersTheApiScan);
