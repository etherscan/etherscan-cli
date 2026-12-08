"use strict";

const fs = require("node:fs");
const path = require("node:path");

const pinnedUsesPattern = /^[^@\s]+@[0-9a-f]{40}$/;
const versionCommentPattern = /^#\s*v\d+/;
const goInstallLatestPattern = /\bgo\s+install\s+\S+@latest(?:\s|$)/;

function stripQuotes(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function splitYamlValueAndComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && raw[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      return {
        value: raw.slice(0, i).trim(),
        comment: raw.slice(i).trim(),
      };
    }
  }
  return { value: raw.trim(), comment: "" };
}

function lineIndent(line) {
  const match = /^( *)/.exec(line);
  return match ? match[1].length : 0;
}

function validateWorkflowContent(filename, content) {
  const errors = [];
  const lines = content.split(/\r?\n/);

  let hasTopLevelPermissions = false;
  let inTopLevelPermissions = false;
  let inTopLevelOn = false;
  let inTopLevelJobs = false;
  let stepsIndent = -1;
  let stepItemIndent = -1;
  let currentStep = null;
  let blockScalarIndent = -1;
  let blockScalarIsRun = false;

  const flushStep = () => {
    if (!currentStep) {
      return;
    }
    if (currentStep.hasCheckout && !currentStep.hasPersistCredentialsFalse) {
      errors.push(
        `${filename}:${currentStep.checkoutLine}: actions/checkout must set persist-credentials: false`,
      );
    }
    currentStep = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (trimmed === "") {
      continue;
    }
    const indent = lineIndent(rawLine);

    if (blockScalarIndent >= 0) {
      if (indent > blockScalarIndent) {
        if (blockScalarIsRun && goInstallLatestPattern.test(trimmed)) {
          errors.push(`${filename}:${lineNum}: unpinned 'go install ...@latest' is disallowed`);
        }
        continue;
      }
      blockScalarIndent = -1;
      blockScalarIsRun = false;
    }

    if (trimmed.startsWith("#")) {
      continue;
    }

    if (indent === 0 && !trimmed.startsWith("-")) {
      flushStep();
      stepsIndent = -1;
      stepItemIndent = -1;
      inTopLevelPermissions = false;
      inTopLevelOn = false;
      inTopLevelJobs = false;

      if (/^permissions\s*:/.test(trimmed)) {
        hasTopLevelPermissions = true;
        const rest = splitYamlValueAndComment(trimmed.replace(/^permissions\s*:/, "")).value;
        if (rest === "") {
          inTopLevelPermissions = true;
        } else if (rest === "write-all" || /:\s*write\b/.test(rest)) {
          errors.push(
            `${filename}:${lineNum}: top-level permissions must not grant write access (${rest})`,
          );
        }
      } else if (/^on\s*:/.test(trimmed)) {
        const rest = splitYamlValueAndComment(trimmed.replace(/^on\s*:/, "")).value;
        if (/\bpull_request_target\b/.test(rest)) {
          errors.push(`${filename}:${lineNum}: pull_request_target trigger is disallowed`);
        }
        if (rest === "") {
          inTopLevelOn = true;
        }
      } else if (/^jobs\s*:/.test(trimmed)) {
        inTopLevelJobs = true;
      }
      continue;
    }

    if (inTopLevelPermissions) {
      if (/\bwrite-all\b/.test(trimmed) || /:\s*write\b/.test(trimmed)) {
        errors.push(
          `${filename}:${lineNum}: top-level permissions must not grant write access (${trimmed})`,
        );
      }
      continue;
    }

    if (inTopLevelOn) {
      if (/^pull_request_target\s*:/.test(trimmed) || /^-\s*pull_request_target\b/.test(trimmed)) {
        errors.push(`${filename}:${lineNum}: pull_request_target trigger is disallowed`);
      }
      continue;
    }

    if (inTopLevelJobs) {
      if (stepsIndent >= 0 && indent < stepsIndent) {
        flushStep();
        stepsIndent = -1;
        stepItemIndent = -1;
      }
      if (!currentStep && stepsIndent < 0 && /^permissions\s*:/.test(trimmed)) {
        const rest = splitYamlValueAndComment(trimmed.replace(/^permissions\s*:/, "")).value;
        if (rest === "write-all") {
          errors.push(`${filename}:${lineNum}: job permissions must not grant write-all`);
        }
      }
      if (/^steps\s*:/.test(trimmed)) {
        flushStep();
        stepsIndent = indent;
        stepItemIndent = -1;
        continue;
      }
      if (stepsIndent >= 0 && /^-\s+/.test(trimmed)) {
        if (stepItemIndent === -1 && indent >= stepsIndent) {
          stepItemIndent = indent;
        }
        if (indent === stepItemIndent) {
          flushStep();
          currentStep = {
            indent,
            hasCheckout: false,
            checkoutLine: 0,
            hasPersistCredentialsFalse: false,
            inWith: false,
            withIndent: -1,
          };
        }
      }
    }

    if (goInstallLatestPattern.test(trimmed)) {
      errors.push(`${filename}:${lineNum}: unpinned 'go install ...@latest' is disallowed`);
    }

    const kvMatch = /^(?:-\s*)?([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (kvMatch) {
      const val = splitYamlValueAndComment(kvMatch[2]).value;
      if (/^[|>][+-]?\d*$/.test(val)) {
        blockScalarIndent = indent;
        blockScalarIsRun = kvMatch[1] === "run";
        if (currentStep) {
          currentStep.inWith = false;
        }
        continue;
      }
    }

    const usesMatch = /^(?:-\s*)?uses\s*:\s*(.+)$/.exec(trimmed);
    if (usesMatch) {
      const { value, comment } = splitYamlValueAndComment(usesMatch[1]);
      const actionRef = stripQuotes(value);
      if (!actionRef.startsWith("./") && !actionRef.startsWith("docker://")) {
        if (!pinnedUsesPattern.test(actionRef)) {
          errors.push(
            `${filename}:${lineNum}: external action ${actionRef} must be pinned to a full 40-char commit SHA`,
          );
        } else if (!versionCommentPattern.test(comment)) {
          errors.push(
            `${filename}:${lineNum}: pinned action ${actionRef} must include a '# v...' version comment`,
          );
        }
      }
      if (currentStep && actionRef.startsWith("actions/checkout@")) {
        currentStep.hasCheckout = true;
        currentStep.checkoutLine = lineNum;
      }
      if (currentStep) {
        currentStep.inWith = false;
      }
      continue;
    }

    if (currentStep) {
      if (currentStep.inWith && indent <= currentStep.withIndent) {
        currentStep.inWith = false;
      }
      if (/^(?:-\s*)?with\s*:/.test(trimmed)) {
        currentStep.inWith = true;
        currentStep.withIndent = indent;
        continue;
      }
      if (currentStep.inWith) {
        const persistMatch = /^persist-credentials\s*:\s*(.+)$/.exec(trimmed);
        if (persistMatch) {
          const val = stripQuotes(splitYamlValueAndComment(persistMatch[1]).value);
          if (val === "false") {
            currentStep.hasPersistCredentialsFalse = true;
          }
        }
      }
    }
  }

  flushStep();

  if (!hasTopLevelPermissions) {
    errors.push(`${filename}: missing top-level permissions declaration`);
  }

  return errors;
}

function validateWorkflowDir(workflowsDir) {
  if (!fs.existsSync(workflowsDir)) {
    throw new Error(`workflows directory not found: ${workflowsDir}`);
  }
  const files = fs
    .readdirSync(workflowsDir)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort();
  if (files.length === 0) {
    throw new Error(`no workflow files found in ${workflowsDir}`);
  }
  const allErrors = [];
  for (const file of files) {
    const fullPath = path.join(workflowsDir, file);
    const content = fs.readFileSync(fullPath, "utf8");
    allErrors.push(...validateWorkflowContent(file, content));
  }
  return { files, errors: allErrors };
}

function main() {
  const workflowsDir = path.resolve(__dirname, "..", ".github", "workflows");
  const { files, errors } = validateWorkflowDir(workflowsDir);
  if (errors.length > 0) {
    for (const err of errors) {
      console.error(`workflow security check failed: ${err}`);
    }
    process.exit(1);
  }
  console.log(`Workflow security checks passed (${files.length} files: ${files.join(", ")}).`);
}

module.exports = {
  validateWorkflowContent,
  validateWorkflowDir,
};

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`Workflow security check failed: ${error.message}`);
    process.exit(1);
  }
}
