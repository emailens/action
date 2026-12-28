import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";

// Runs the scripts of action.yml the way GitHub does. `shell: bash` means
// `bash --noprofile --norc -e -o pipefail`: -e is on before the script starts,
// so a failing command ends the step unless the script turns it off.
const yml = readFileSync(new URL("./action.yml", import.meta.url), "utf8");
const dirs = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** The `run: |` script of the step with this id. */
function script(id) {
  const lines = yml.split(/\r?\n/);
  const step = lines.indexOf(`      id: ${id}`);
  const run = lines.indexOf("      run: |", step);
  assert.ok(step > 0 && run > step, `no script for step ${id}`);
  const end = lines.findIndex((l, i) => i > run && /^ {0,7}\S/.test(l));
  return lines
    .slice(run + 1, end === -1 ? undefined : end)
    .map((l) => l.slice(8))
    .join("\n");
}

/** Runs a step with `commands` (name to bash body) in front of the real ones. */
function runStep(id, env, commands = {}) {
  const dir = mkdtempSync(join(tmpdir(), "emailens-action-"));
  dirs.push(dir);
  for (const [name, body] of Object.entries(commands)) {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  const files = { output: join(dir, "output"), summary: join(dir, "summary") };
  for (const f of Object.values(files)) writeFileSync(f, "");
  writeFileSync(join(dir, "step.sh"), script(id));
  const pathKey =
    Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const r = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-e", "-o", "pipefail", "step.sh"],
    {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        [pathKey]: dir + delimiter + process.env[pathKey],
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: files.output,
        GITHUB_STEP_SUMMARY: files.summary,
        ...env,
      },
    },
  );
  return {
    code: r.status,
    log: r.stdout + r.stderr,
    output: readFileSync(files.output, "utf8"),
    summary: readFileSync(files.summary, "utf8"),
  };
}

/** An `npx` that prints this answer and exits with this code, as the CLI does. */
const cli = (answer, code) => ({
  npx: `cat <<'JSON'\n${JSON.stringify(answer)}\nJSON\nexit ${code}`,
});
const inboxEnv = {
  EMAILENS_API_KEY: "test-key",
  INPUT_TIMEOUT: "60",
  INPUT_FAIL_ON: "all",
};
const changed = {
  pass: false,
  code: 1,
  failures: ["1 link is missing."],
  message: { subject: "Verify your email" },
  verdict: { pass: false, sinceLast: "1 change since last time." },
};

test("inbox: a changed email fails the step and says why", () => {
  const r = runStep("inbox", inboxEnv, cli(changed, 1));
  assert.equal(r.code, 1);
  assert.match(r.log, /::error::1 link is missing\./);
  assert.match(r.output, /passed=false/);
  assert.match(r.output, /✗ 1 link is missing\./);
  assert.match(r.summary, /Verify your email: changed\./);
});

test("inbox: an email that never came fails the step and says so", () => {
  const r = runStep(
    "inbox",
    inboxEnv,
    cli({ pass: false, code: 2, error: "No email arrived in 60 s." }, 2),
  );
  assert.equal(r.code, 2);
  assert.match(r.log, /No email arrived in 60 s\./);
  assert.match(r.summary, /not checked\.[\s\S]*No email arrived in 60 s\./);
});

test("inbox: an unchanged email passes", () => {
  const r = runStep(
    "inbox",
    inboxEnv,
    cli({ ...changed, pass: true, code: 0, failures: [] }, 0),
  );
  assert.equal(r.code, 0);
  assert.match(r.output, /passed=true/);
});

test("inbox-start: a run that could not start says why", () => {
  const r = runStep(
    "inbox_start",
    { EMAILENS_API_KEY: "test-key", INPUT_TEST_ID: "abc" },
    cli({ error: "Email test not found." }, 2),
  );
  assert.equal(r.code, 2);
  assert.match(r.log, /Email test not found\./);
});

test("inbox-start: an answer without a run ID fails the step", () => {
  const r = runStep(
    "inbox_start",
    { EMAILENS_API_KEY: "test-key", INPUT_TEST_ID: "abc" },
    cli({}, 0),
  );
  assert.equal(r.code, 1);
  assert.match(r.log, /did not return a run ID/);
});

test("templates: a file that cannot be read is named, and fails the step", () => {
  const r = runStep(
    "check",
    {
      INPUT_PATTERN: "*.sh",
      INPUT_THRESHOLD: "70",
      INPUT_FORMAT: "html",
      INPUT_MAX_FILES: "1",
      INPUT_FAIL_ON_ERROR: "true",
    },
    // jq fails only when it is given the file.
    { jq: 'case "$*" in *step.sh*) exit 2;; esac', curl: "exit 1" },
  );
  assert.equal(r.code, 1);
  assert.match(r.log, /::error file=step\.sh::Failed to read file/);
  assert.match(r.output, /passed=false/);
});

// `curl -o <file> -w %{http_code}`: writes the answer, prints the status.
const api = (status, answer) => ({
  curl: `while [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done
cat > "$out" <<'JSON'\n${JSON.stringify(answer)}\nJSON\nprintf ${status}`,
});
// GitHub's runners have jq; a Windows machine may not.
const noJq = spawnSync("bash", ["-c", "command -v jq"]).status !== 0;
const scored = (score) => ({
  id: "p1",
  compatibilityScores: { "gmail-web": { score, errors: 0, warnings: 0 } },
});

for (const [name, answer, code, says] of [
  ["a score above the threshold passes", api(200, scored(95)), 0, /pass/],
  ["a score below it fails", api(200, scored(40)), 1, /below threshold 70/],
  ["an API error fails", api(400, { error: "Bad HTML" }), 1, /Bad HTML/],
]) {
  test(`templates: ${name}`, { skip: noJq && "jq is not installed" }, () => {
    const r = runStep(
      "check",
      {
        INPUT_PATTERN: "*.sh",
        INPUT_THRESHOLD: "70",
        INPUT_FORMAT: "html",
        INPUT_MAX_FILES: "1",
        INPUT_FAIL_ON_ERROR: "true",
      },
      answer,
    );
    assert.equal(r.code, code, r.log);
    assert.match(r.log, says);
    assert.match(r.output, new RegExp(`passed=${code === 0}`));
  });
}
