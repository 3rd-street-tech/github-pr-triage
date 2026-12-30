// Extract the pure functions from the userscript for testing.
//
// The userscript stays a single distributable file with no test hook:
// this helper slices the named top-level function declarations out of
// the shipped source and evaluates them in isolation, exactly the
// technique the project's original out-of-repo harness used. If a
// function is renamed or stops being a top-level declaration, the
// extraction throws and the suite fails loudly rather than silently
// testing nothing.
const fs = require('fs');
const path = require('path');

const SCRIPT_PATH = path.join(__dirname, '..', 'github-pr-files-lines-count.user.js');
const FIXTURES_DIR = path.join(__dirname, 'fixtures');

function readScript() {
  return fs.readFileSync(SCRIPT_PATH, 'utf8');
}

function readFixture(name) {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
}

function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`function ${name} not found`);
  // back up to the start of the line (include leading indent)
  const lineStart = src.lastIndexOf('\n', start) + 1;
  // find the matching closing: functions in this file end with "\n  }\n" at IIFE indent
  const endMarker = '\n  }\n';
  const end = src.indexOf(endMarker, start);
  if (end === -1) throw new Error(`end of ${name} not found`);
  return src.slice(lineStart, end + endMarker.length);
}

function loadFunctions(names, src = readScript()) {
  const code = names.map((n) => extractFunction(src, n)).join('\n');
  const fn = new Function(`${code}\nreturn { ${names.join(', ')} };`);
  return fn.call({});
}

module.exports = { SCRIPT_PATH, FIXTURES_DIR, readScript, readFixture, extractFunction, loadFunctions };
