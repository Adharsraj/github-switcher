#!/usr/bin/env node
/**
 * ghs — GitHub account switcher
 *
 * Gives every GitHub account its own SSH key and SSH host alias, so cloning,
 * pulling and pushing always use the right account. This fixes
 * "remote: Repository not found", which Git reports when it signs in as an
 * account that has no access to the private repository.
 *
 * Works on Windows, macOS and Linux. Needs Node 18+, Git and OpenSSH
 * (ssh-keygen ships with Git for Windows and Windows 10/11).
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const readline = require('readline/promises');

const HOME = os.homedir();
const SSH_DIR = path.join(HOME, '.ssh');
const SSH_CONFIG = path.join(SSH_DIR, 'config');
const DATA_DIR = path.join(HOME, '.ghswitch');
const DB_FILE = path.join(DATA_DIR, 'accounts.json');
const IS_WIN = process.platform === 'win32';

// ---------- tiny colour helpers ----------
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = c(1), dim = c(2), red = c(31), green = c(32), yellow = c(33), cyan = c(36);
const ok = (m) => console.log(green('✔ ') + m);
const warn = (m) => console.log(yellow('! ') + m);
const fail = (m) => { console.error(red('✖ ') + m); process.exit(1); };

// ---------- storage ----------
function loadDb() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch { return { accounts: [] }; }
}
function saveDb(db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}
function findAccount(db, label) {
  return db.accounts.find((a) => a.label.toLowerCase() === String(label).toLowerCase());
}

// ---------- paths / names ----------
const hostAlias = (label) => `github.com-${label}`;
const keyFile = (label) => path.join(SSH_DIR, `ghs_${label}`);
const keyRef = (label) => `~/.ssh/ghs_${label}`; // ~ works for OpenSSH on every OS
const validLabel = (s) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,30}$/.test(s);

// ---------- process helpers ----------
function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', ...opts });
}
function has(cmd) {
  const r = run(IS_WIN ? 'where' : 'which', [cmd]);
  return r.status === 0;
}
function openUrl(url) {
  try {
    if (IS_WIN) run('cmd', ['/c', 'start', '', url]);
    else if (process.platform === 'darwin') run('open', [url]);
    else run('xdg-open', [url], { stdio: 'ignore' });
  } catch { /* best effort */ }
}
function copyToClipboard(text) {
  const tries = IS_WIN ? [['clip', []]]
    : process.platform === 'darwin' ? [['pbcopy', []]]
    : [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]];
  for (const [cmd, args] of tries) {
    try {
      const r = run(cmd, args, { input: text });
      if (r.status === 0) return true;
    } catch { /* try next */ }
  }
  return false;
}

// ---------- SSH config block management ----------
function blockFor(acc) {
  return [
    `# >>> ghs:${acc.label}`,
    `Host ${hostAlias(acc.label)}`,
    `  HostName github.com`,
    `  User git`,
    `  IdentityFile ${keyRef(acc.label)}`,
    `  IdentitiesOnly yes`,
    `# <<< ghs:${acc.label}`,
  ].join('\n');
}
function readSshConfig() {
  try { return fs.readFileSync(SSH_CONFIG, 'utf8'); } catch { return ''; }
}
function stripBlock(text, label) {
  const esc = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\n?# >>> ghs:${esc}\\n[\\s\\S]*?# <<< ghs:${esc}\\n?`, 'g');
  return text.replace(re, '\n').replace(/\n{3,}/g, '\n\n');
}
function writeSshBlock(acc) {
  fs.mkdirSync(SSH_DIR, { recursive: true });
  let text = stripBlock(readSshConfig(), acc.label).trimEnd();
  text = (text ? text + '\n\n' : '') + blockFor(acc) + '\n';
  fs.writeFileSync(SSH_CONFIG, text);
  if (!IS_WIN) fs.chmodSync(SSH_CONFIG, 0o600);
}
function removeSshBlock(label) {
  const text = readSshConfig();
  if (text) fs.writeFileSync(SSH_CONFIG, stripBlock(text, label).trimStart());
}

// ---------- GitHub URL parsing ----------
/** Accepts https://github.com/o/r(.git), git@github.com:o/r.git, git@github.com-x:o/r, o/r */
function parseRepo(input) {
  const s = String(input).trim();
  let m =
    s.match(/^https?:\/\/(?:[^@/]+@)?github\.com\/([^/]+)\/([^/#?]+?)(?:\.git)?\/?(?:[#?].*)?$/i) ||
    s.match(/^(?:ssh:\/\/)?git@github\.com(?:-[\w-]+)?[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i) ||
    s.match(/^([\w.-]+)\/([\w.-]+?)(?:\.git)?$/);
  return m ? { owner: m[1], repo: m[2] } : null;
}
const sshUrl = (acc, { owner, repo }) => `git@${hostAlias(acc.label)}:${owner}/${repo}.git`;

// ---------- interactive helpers ----------
// Line reader that buffers input, so it works both when typing and when piped.
let rl, lines = [], waiters = [], ended = false;
function prompt() {
  if (!rl) {
    rl = readline.createInterface({ input: process.stdin, terminal: false });
    rl.on('line', (l) => (waiters.length ? waiters.shift()(l) : lines.push(l)));
    rl.on('close', () => { ended = true; while (waiters.length) waiters.shift()(''); });
  }
  return rl;
}
async function ask(q, def) {
  prompt();
  process.stdout.write(`${q}${def ? dim(` (${def})`) : ''}: `);
  const a = lines.length ? lines.shift() : ended ? '' : await new Promise((r) => waiters.push(r));
  if (!process.stdin.isTTY) process.stdout.write('\n');
  return a.trim() || def || '';
}
async function pickAccount(db, title = 'Choose an account') {
  if (!db.accounts.length) fail('No accounts yet. Run: ghs add');
  if (db.accounts.length === 1) return db.accounts[0];
  console.log(bold(title));
  db.accounts.forEach((a, i) => console.log(`  ${cyan(i + 1)}) ${a.label} ${dim(`— ${a.username || ''} <${a.email}>`)}`));
  const n = parseInt(await ask('Number'), 10);
  const acc = db.accounts[n - 1];
  if (!acc) fail('Invalid choice.');
  return acc;
}
function close() { if (rl) rl.close(); }

// ---------- commands ----------
async function cmdAdd(args) {
  if (!has('ssh-keygen')) fail('ssh-keygen not found. Install Git (Windows: Git for Windows) or OpenSSH first.');
  const db = loadDb();
  console.log(bold('\nAdd a GitHub account\n'));
  const label = args[0] || await ask('Short label (e.g. personal, work)');
  if (!validLabel(label)) fail('Label may contain letters, numbers, - and _ only.');
  if (findAccount(db, label)) fail(`Account "${label}" already exists.`);
  const username = await ask('GitHub username');
  const name = await ask('Name for commits', username);
  const email = await ask('Email for commits');
  if (!email) fail('Email is required.');

  const kf = keyFile(label);
  fs.mkdirSync(SSH_DIR, { recursive: true });
  if (fs.existsSync(kf)) {
    warn(`Key ${kf} already exists — reusing it.`);
  } else {
    const r = run('ssh-keygen', ['-t', 'ed25519', '-C', email, '-f', kf, '-N', ''], { stdio: ['ignore', 'ignore', 'pipe'] });
    if (r.status !== 0) fail('ssh-keygen failed: ' + (r.stderr || r.error));
    ok(`Created SSH key ${kf}`);
  }

  const acc = { label, username, name, email, created: new Date().toISOString() };
  db.accounts.push(acc);
  saveDb(db);
  writeSshBlock(acc);
  ok(`Added "${hostAlias(label)}" to ${SSH_CONFIG}`);

  const pub = fs.readFileSync(kf + '.pub', 'utf8').trim();
  console.log('\n' + bold('Last step: add this public key to the GitHub account ') + cyan(username || label));
  console.log(dim('Sign in to GitHub as that account first, then paste it at Settings → SSH and GPG keys → New SSH key.\n'));
  console.log(pub + '\n');
  if (copyToClipboard(pub)) ok('Public key copied to clipboard.');
  const go = await ask('Open the GitHub "New SSH key" page now? [Y/n]', 'Y');
  if (/^y/i.test(go)) openUrl('https://github.com/settings/ssh/new');
  console.log(`\nWhen done, check it with: ${cyan(`ghs test ${label}`)}\n`);
}

function cmdList() {
  const db = loadDb();
  if (!db.accounts.length) return console.log('No accounts yet. Run: ' + cyan('ghs add'));
  console.log(bold('\nAccounts\n'));
  for (const a of db.accounts) {
    console.log(`  ${cyan(a.label.padEnd(14))} ${(a.username || '').padEnd(20)} ${dim(`<${a.email}>`)}  ${dim('host: ' + hostAlias(a.label))}`);
  }
  console.log();
}

async function cmdTest(args) {
  const db = loadDb();
  const acc = args[0] ? findAccount(db, args[0]) : await pickAccount(db);
  if (!acc) fail(`No account "${args[0]}".`);
  console.log(dim(`Testing ssh -T git@${hostAlias(acc.label)} ...`));
  const r = run('ssh', ['-T', '-o', 'StrictHostKeyChecking=accept-new', `git@${hostAlias(acc.label)}`]);
  const out = (r.stdout || '') + (r.stderr || '');
  const m = out.match(/Hi ([^!]+)!/);
  if (m) {
    ok(`Connected to GitHub as ${bold(m[1])}`);
    if (acc.username && m[1].toLowerCase() !== acc.username.toLowerCase())
      warn(`Expected "${acc.username}". This key is added to a different GitHub account.`);
  } else {
    console.log(out.trim());
    fail('Could not authenticate. Make sure the public key was added to the right GitHub account (ghs key ' + acc.label + ').');
  }
}

function cmdKey(args) {
  const db = loadDb();
  const acc = findAccount(db, args[0] || '');
  if (!acc) fail('Usage: ghs key <label>');
  const pub = fs.readFileSync(keyFile(acc.label) + '.pub', 'utf8').trim();
  console.log(pub);
  if (copyToClipboard(pub)) ok('Copied to clipboard.');
}

function setIdentity(dir, acc) {
  run('git', ['-C', dir, 'config', 'user.name', acc.name]);
  run('git', ['-C', dir, 'config', 'user.email', acc.email]);
}

async function cmdClone(args) {
  const db = loadDb();
  let [url, label, dir] = args;
  if (!url) url = await ask('Repository URL or owner/repo');
  const parsed = parseRepo(url);
  if (!parsed) fail(`Not a GitHub repository: ${url}`);
  const acc = label ? findAccount(db, label) : await pickAccount(db, 'Clone with which account?');
  if (!acc) fail(`No account "${label}". Run: ghs list`);
  const target = dir || parsed.repo;
  const remote = sshUrl(acc, parsed);
  console.log(dim(`git clone ${remote} ${target}`));
  const r = run('git', ['clone', remote, target], { stdio: 'inherit' });
  if (r.status !== 0) {
    console.log();
    fail(`Clone failed. Check that "${acc.username || acc.label}" can access ${parsed.owner}/${parsed.repo} (ghs test ${acc.label}).`);
  }
  setIdentity(target, acc);
  ok(`Cloned into ${target} as ${bold(acc.label)} — commits will use ${acc.name} <${acc.email}>`);
}

async function cmdUse(args) {
  const db = loadDb();
  const inRepo = run('git', ['rev-parse', '--is-inside-work-tree']).stdout?.trim() === 'true';
  if (!inRepo) fail('Run this inside a Git repository folder.');
  const acc = args[0] ? findAccount(db, args[0]) : await pickAccount(db, 'Use which account for this repo?');
  if (!acc) fail(`No account "${args[0]}".`);
  const remoteName = args[1] || 'origin';
  const cur = run('git', ['remote', 'get-url', remoteName]).stdout?.trim();
  if (!cur) fail(`Remote "${remoteName}" not found.`);
  const parsed = parseRepo(cur);
  if (!parsed) fail(`Remote "${remoteName}" is not a GitHub URL: ${cur}`);
  const next = sshUrl(acc, parsed);
  run('git', ['remote', 'set-url', remoteName, next]);
  setIdentity('.', acc);
  ok(`${remoteName}: ${dim(cur)} → ${next}`);
  ok(`Commits in this repo will use ${acc.name} <${acc.email}>`);
}

function cmdStatus() {
  const db = loadDb();
  const inRepo = run('git', ['rev-parse', '--is-inside-work-tree']).stdout?.trim() === 'true';
  if (!inRepo) return console.log('Not inside a Git repository.');
  const url = run('git', ['remote', 'get-url', 'origin']).stdout?.trim() || '(no origin)';
  const name = run('git', ['config', 'user.name']).stdout?.trim();
  const email = run('git', ['config', 'user.email']).stdout?.trim();
  const m = url.match(/github\.com-([\w-]+):/);
  const acc = m && findAccount(db, m[1]);
  console.log(`origin : ${url}`);
  console.log(`account: ${acc ? green(acc.label) : yellow('none (default GitHub login) — run: ghs use')}`);
  console.log(`commits: ${name} <${email}>`);
}

async function cmdRemove(args) {
  const db = loadDb();
  const acc = args[0] ? findAccount(db, args[0]) : await pickAccount(db, 'Remove which account?');
  if (!acc) fail(`No account "${args[0]}".`);
  const sure = await ask(`Remove "${acc.label}" from ghs and ~/.ssh/config? [y/N]`, 'N');
  if (!/^y/i.test(sure)) return console.log('Cancelled.');
  db.accounts = db.accounts.filter((a) => a !== acc);
  saveDb(db);
  removeSshBlock(acc.label);
  ok(`Removed "${acc.label}". Its key files were kept at ${keyFile(acc.label)} (delete them yourself if unused).`);
}

function help() {
  console.log(`
${bold('ghs')} — switch between GitHub accounts without "Repository not found"

  ${cyan('ghs')}                          interactive menu
  ${cyan('ghs add')} [label]              add an account (creates its own SSH key)
  ${cyan('ghs list')}                     show accounts
  ${cyan('ghs test')} [label]             check which GitHub user a key signs in as
  ${cyan('ghs clone')} <url> [label] [dir] clone using an account
  ${cyan('ghs use')} [label] [remote]     switch the current repo to an account
  ${cyan('ghs status')}                   show which account the current repo uses
  ${cyan('ghs key')} <label>              print + copy an account's public key
  ${cyan('ghs remove')} [label]           remove an account

  Example:
    ghs add work
    ghs clone https://github.com/my-company/app.git work
`);
}

async function menu() {
  const db = loadDb();
  console.log(bold('\nGitHub Account Switcher'));
  console.log(dim(`${db.accounts.length} account(s): ${db.accounts.map((a) => a.label).join(', ') || 'none'}\n`));
  const items = [
    ['Clone a repository', () => cmdClone([])],
    ['Switch this repo to an account', () => cmdUse([])],
    ['Show this repo\'s account', () => cmdStatus()],
    ['Add an account', () => cmdAdd([])],
    ['List accounts', () => cmdList()],
    ['Test an account', () => cmdTest([])],
    ['Remove an account', () => cmdRemove([])],
  ];
  items.forEach(([t], i) => console.log(`  ${cyan(i + 1)}) ${t}`));
  console.log(`  ${cyan(0)}) Exit\n`);
  const n = parseInt(await ask('Choose'), 10);
  if (!n) return;
  const item = items[n - 1];
  if (!item) fail('Invalid choice.');
  await item[1]();
}

// ---------- main ----------
if (require.main === module) (async () => {
  const [cmd, ...args] = process.argv.slice(2);
  const table = {
    add: cmdAdd, list: cmdList, ls: cmdList, test: cmdTest, clone: cmdClone,
    use: cmdUse, switch: cmdUse, status: cmdStatus, key: cmdKey,
    remove: cmdRemove, rm: cmdRemove, help, '-h': help, '--help': help,
  };
  try {
    if (!cmd) await menu();
    else if (table[cmd]) await table[cmd](args);
    else { console.error(red(`Unknown command: ${cmd}`)); help(); process.exitCode = 1; }
  } finally { close(); }
})();

module.exports = { parseRepo, stripBlock, blockFor };
