'use strict';

/**
 * Fast Forward PR action.
 *
 * Performs a fast-forward-only merge of a pull request entirely through the
 * GitHub REST API:
 *   1. compare base...head to confirm the base is an ancestor of the head, and
 *   2. update the base branch ref to the head commit (non-forced).
 *
 * There is no repository checkout and no git invocation, so a run is just a
 * couple of HTTP calls. The file has no third-party dependencies; it relies on
 * Node 20's global fetch and the standard Actions environment variables.
 */

const fs = require('fs');

const API = process.env.GITHUB_API_URL || 'https://api.github.com';

// ---------------------------------------------------------------------------
// Minimal @actions/core replacement
// ---------------------------------------------------------------------------

function getInput(name) {
  const key = `INPUT_${name.toUpperCase().replace(/[ -]/g, '_')}`;
  return (process.env[key] || '').trim();
}

function getBooleanInput(name) {
  return ['true', '1', 'yes'].includes(getInput(name).toLowerCase());
}

function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  const line = `${name}<<__GHADELIM__\n${value}\n__GHADELIM__\n`;
  if (file) fs.appendFileSync(file, line);
}

function info(msg) {
  process.stdout.write(`${msg}\n`);
}

function notice(msg) {
  process.stdout.write(`::notice::${msg}\n`);
}

function setFailed(msg) {
  process.exitCode = 1;
  process.stdout.write(`::error::${msg}\n`);
}

// ---------------------------------------------------------------------------
// GitHub API helper
// ---------------------------------------------------------------------------

async function gh(token, method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      'User-Agent': 'fast-forward-action',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await res.text();
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { message: text };
    }
  }

  if (!res.ok) {
    const err = new Error(
      `GitHub API ${method} ${path} -> ${res.status}: ${data.message || res.statusText}`
    );
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function readEvent() {
  const p = process.env.GITHUB_EVENT_PATH;
  if (p && fs.existsSync(p)) {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  }
  return {};
}

function fill(template, vars) {
  return template.replace(/\{(base|head|sha)\}/g, (_, k) => vars[k] ?? '');
}

// ---------------------------------------------------------------------------
// Side effects (best-effort; never fail the run because one of these failed)
// ---------------------------------------------------------------------------

async function postComment(token, owner, repo, prNumber, body, vars) {
  if (!body) return;
  try {
    await gh(token, 'POST', `/repos/${owner}/${repo}/issues/${prNumber}/comments`, {
      body: fill(body, vars),
    });
  } catch (e) {
    info(`Could not post comment: ${e.message}`);
  }
}

async function react(token, owner, repo, commentId, content) {
  if (!commentId) return;
  try {
    await gh(
      token,
      'POST',
      `/repos/${owner}/${repo}/issues/comments/${commentId}/reactions`,
      { content }
    );
  } catch {
    /* reactions are cosmetic; ignore failures */
  }
}

async function setStatus(token, owner, repo, sha, state, description) {
  try {
    await gh(token, 'POST', `/repos/${owner}/${repo}/statuses/${sha}`, {
      state,
      context: 'fast-forward',
      description: description.slice(0, 140),
    });
  } catch (e) {
    info(`Could not set commit status: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function run() {
  const token = getInput('github_token') || process.env.GITHUB_TOKEN;
  if (!token) {
    return setFailed('No token provided. Set the `github_token` input or the GITHUB_TOKEN env var.');
  }

  const [owner, repo] = (process.env.GITHUB_REPOSITORY || '').split('/');
  if (!owner || !repo) {
    return setFailed('GITHUB_REPOSITORY is not set or malformed.');
  }

  const eventName = process.env.GITHUB_EVENT_NAME;
  const event = readEvent();
  const mergeCommand = getInput('merge_command') || '/fast-forward';
  const updateStatus = getBooleanInput('update_status');

  // Resolve the pull request number and (for comments) the comment id.
  let prNumber;
  let commentId;

  if (eventName === 'issue_comment') {
    if (!event.issue || !event.issue.pull_request) {
      info('Comment is not on a pull request; nothing to do.');
      return;
    }
    const body = (event.comment && event.comment.body) || '';
    const triggered = body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .some((l) => l === mergeCommand || l.startsWith(`${mergeCommand} `));
    if (!triggered) {
      info(`Comment does not contain the command "${mergeCommand}"; nothing to do.`);
      return;
    }
    prNumber = event.issue.number;
    commentId = event.comment && event.comment.id;
  } else if (event.pull_request) {
    prNumber = event.pull_request.number;
  } else if (getInput('pull_request_number')) {
    prNumber = Number(getInput('pull_request_number'));
  } else {
    return setFailed(
      'Could not determine the pull request number. Use an issue_comment or pull_request event, ' +
        'or pass the `pull_request_number` input.'
    );
  }

  await react(token, owner, repo, commentId, 'eyes');

  // Look up the PR to find the base/head branches and the head commit.
  const pr = await gh(token, 'GET', `/repos/${owner}/${repo}/pulls/${prNumber}`);
  const base = pr.base.ref;
  const head = pr.head.ref;
  const headSha = pr.head.sha;
  const vars = { base, head, sha: headSha };

  info(`Pull request #${prNumber}: fast-forward ${base} -> ${head} (${headSha}).`);

  // Optional allowlist: only fast-forward when the base branch is permitted.
  const allowedBases = getInput('allowed_base_branches')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (allowedBases.length && !allowedBases.includes(base)) {
    setOutput('base', base);
    setOutput('head', head);
    setOutput('sha', headSha);
    setOutput('status', 'blocked');
    setOutput('merged', 'false');
    if (updateStatus) {
      await setStatus(token, owner, repo, headSha, 'failure', `Base branch ${base} is not allowed`);
    }
    await react(token, owner, repo, commentId, '-1');
    const allowedList = allowedBases.map((b) => `\`${b}\``).join(', ');
    const text =
      getInput('blocked_message') ||
      `:no_entry: Fast-forwarding \`${base}\` is not allowed. ` +
        `Only these base branches may be fast-forwarded: ${allowedList}.`;
    await postComment(token, owner, repo, prNumber, text, vars);
    return setFailed(`Base branch "${base}" is not in the allowed list: ${allowedBases.join(', ')}.`);
  }

  // Compare base...head. The merge is a fast-forward only when base is an
  // ancestor of head, i.e. status is "ahead" (head has new commits) or
  // "identical" (already up to date).
  let comparison;
  try {
    comparison = await gh(
      token,
      'GET',
      `/repos/${owner}/${repo}/compare/${base}...${headSha}`
    );
  } catch (e) {
    setOutput('status', 'error');
    setOutput('merged', 'false');
    return setFailed(`Failed to compare ${base}...${head}: ${e.message}`);
  }

  const status = comparison.status; // ahead | behind | identical | diverged
  setOutput('base', base);
  setOutput('head', head);
  setOutput('status', status);

  const succeed = async (sha, message) => {
    setOutput('merged', 'true');
    setOutput('sha', sha);
    if (updateStatus) await setStatus(token, owner, repo, headSha, 'success', 'Fast-forward succeeded');
    await react(token, owner, repo, commentId, '+1');
    const text =
      getInput('success_message') ||
      message ||
      `:white_check_mark: Fast-forwarded \`${base}\` to \`${head}\` (\`${sha}\`).`;
    await postComment(token, owner, repo, prNumber, text, vars);
    notice(message || `Fast-forwarded ${base} to ${sha}.`);
  };

  const failWith = async (reason) => {
    setOutput('merged', 'false');
    setOutput('sha', comparison.base_commit ? comparison.base_commit.sha : '');
    if (updateStatus) await setStatus(token, owner, repo, headSha, 'failure', reason);
    await react(token, owner, repo, commentId, '-1');

    let text = getInput('failure_message');
    const sameMsg = getInput('failure_message_same_stage_and_prod');
    const diffMsg = getInput('failure_message_diff_stage_and_prod');

    if (sameMsg || diffMsg) {
      const production = getInput('production_branch') || 'master';
      const staging = getInput('staging_branch') || 'staging';
      try {
        const cmp = await gh(
          token,
          'GET',
          `/repos/${owner}/${repo}/compare/${production}...${staging}`
        );
        text = (cmp.status === 'identical' ? sameMsg : diffMsg) || text;
      } catch (e) {
        info(`Could not compare ${production}...${staging}: ${e.message}`);
      }
    }

    if (!text) {
      text =
        `:x: Could not fast-forward \`${base}\` to \`${head}\`: the branches have ${reason}. ` +
        `Rebase \`${head}\` onto \`${base}\` and try again.`;
    }
    await postComment(token, owner, repo, prNumber, text, vars);
    setFailed(`Fast-forward not possible: ${reason}.`);
  };

  if (status === 'identical') {
    info(`${base} is already at ${headSha}; nothing to do.`);
    return succeed(headSha, `:white_check_mark: \`${base}\` is already up to date with \`${head}\`.`);
  }

  if (status !== 'ahead') {
    // "behind"  -> base already has commits head does not (head is stale)
    // "diverged"-> both branches have unique commits
    return failWith(status === 'behind' ? 'is behind the base branch' : 'diverged');
  }

  // base is a strict ancestor of head: perform the fast-forward by moving the ref.
  try {
    await gh(token, 'PATCH', `/repos/${owner}/${repo}/git/refs/heads/${base}`, {
      sha: headSha,
      force: false,
    });
  } catch (e) {
    // A 422 here usually means the base moved between the compare and the update.
    setOutput('status', 'error');
    return failWith(`could not be updated (${e.message})`);
  }

  return succeed(headSha);
}

run()
  .catch((e) => setFailed(e.stack || e.message))
  // The global fetch (undici) keeps its connection pool warm, which can keep the
  // event loop alive after all work is done. Everything above is awaited, so it
  // is safe to exit explicitly and keep the run short.
  .finally(() => process.exit(process.exitCode || 0));
