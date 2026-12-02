import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const TAG_CHECK_STEP = /name: Check that the tag matches package\.json[\s\S]*?\n +run: (.+)\n/;
const PACKAGE_VERSION = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;

/** Runs the tag check of the release workflow in a shell, as GitHub Actions does, for the given tag. */
function runTagCheck(tag: string): void {
  const workflow = readFileSync(".github/workflows/release.yml", "utf8");
  const command = TAG_CHECK_STEP.exec(workflow)?.[1] ?? "exit 2";
  execFileSync("bash", ["-e", "-c", command], { env: { ...process.env, TAG: tag }, stdio: "pipe" });
}

/** Checks that the release workflow accepts the tag of the packaged version. */
function acceptsTheMatchingTag(): void {
  runTagCheck(`v${PACKAGE_VERSION}`);
}

/** Checks that the release workflow refuses any other tag. */
function refusesAnotherTag(): void {
  expect(runTagCheck.bind(null, "v0.0.0")).toThrow();
}

it("release workflow accepts the tag that matches package.json", acceptsTheMatchingTag);
it("release workflow refuses a tag that does not match package.json", refusesAnotherTag);
