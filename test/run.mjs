// Self-contained test for the action. Spins up a mock GitHub API on localhost,
// runs index.js as a child process against it, and asserts the outputs/exit code.
// No third-party dependencies. Run with: node test/run.mjs

import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';

const ACTION = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.js');

function mockServer(handlers) {
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const send = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      // PR lookup
      if (/\/pulls\/\d+$/.test(req.url)) {
        return send(200, { base: { ref: 'main' }, head: { ref: 'feature', sha: 'abc123' } });
      }
      // staging vs production compare comes first in the failure branch
      if (req.url.includes('/compare/prod...stage')) {
        return send(200, { status: handlers.stageVsProd || 'identical' });
      }
      if (req.url.includes('/compare/')) {
        return send(200, { status: handlers.compare, base_commit: { sha: 'base000' } });
      }
      if (req.method === 'PATCH' && req.url.includes('/git/refs/heads/')) {
        return handlers.refFails
          ? send(422, { message: 'Update is not a fast forward' })
          : send(200, { object: { sha: 'abc123' } });
      }
      // comments, reactions, statuses
      return send(201, {});
    });
  });
}

function runAction(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [ACTION], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function parseOutputs(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const out = {};
  const re = /^(\w+)<<__GHADELIM__\n([\s\S]*?)\n__GHADELIM__$/gm;
  let m;
  while ((m = re.exec(raw))) out[m[1]] = m[2];
  return out;
}

async function scenario(name, { compare, refFails = false, stageVsProd, inputs = {}, expect }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffa-test-'));
  const eventPath = path.join(dir, 'event.json');
  const outputPath = path.join(dir, 'output.txt');
  fs.writeFileSync(outputPath, '');
  fs.writeFileSync(
    eventPath,
    JSON.stringify({
      issue: { number: 7, pull_request: {} },
      comment: { id: 1, body: 'hello\n/fast-forward\n' },
    })
  );

  const server = mockServer({ compare, refFails, stageVsProd });
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;

  const env = {
    ...process.env,
    GITHUB_API_URL: `http://127.0.0.1:${port}`,
    GITHUB_TOKEN: 'tok',
    GITHUB_REPOSITORY: 'acme/widget',
    GITHUB_EVENT_NAME: 'issue_comment',
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_OUTPUT: outputPath,
    ...inputs,
  };

  const { code } = await runAction(env);
  server.closeAllConnections?.();
  server.close();

  const outputs = parseOutputs(outputPath);
  const checks = { code, merged: outputs.merged, status: outputs.status, ...expect };
  let ok = code === expect.code && outputs.merged === expect.merged && outputs.status === expect.status;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  -> code=${code} merged=${outputs.merged} status=${outputs.status}`);
  if (!ok) {
    console.log('  expected:', expect, '\n  outputs:', outputs);
    process.exitCode = 1;
  }
}

await scenario('ahead -> fast-forwarded', {
  compare: 'ahead',
  expect: { code: 0, merged: 'true', status: 'ahead' },
});
await scenario('identical -> no-op success', {
  compare: 'identical',
  expect: { code: 0, merged: 'true', status: 'identical' },
});
await scenario('behind -> failure', {
  compare: 'behind',
  expect: { code: 1, merged: 'false', status: 'behind' },
});
await scenario('diverged -> failure', {
  compare: 'diverged',
  expect: { code: 1, merged: 'false', status: 'diverged' },
});
await scenario('ref update race -> failure', {
  compare: 'ahead',
  refFails: true,
  expect: { code: 1, merged: 'false', status: 'error' },
});
await scenario('base not in allowlist -> blocked', {
  compare: 'ahead',
  inputs: { INPUT_ALLOWED_BASE_BRANCHES: 'staging, dev' },
  expect: { code: 1, merged: 'false', status: 'blocked' },
});
await scenario('base in allowlist -> fast-forwarded', {
  compare: 'ahead',
  inputs: { INPUT_ALLOWED_BASE_BRANCHES: 'staging, dev, main' },
  expect: { code: 0, merged: 'true', status: 'ahead' },
});

console.log(process.exitCode ? '\nSome tests failed.' : '\nAll tests passed.');
