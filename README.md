# ghs — GitHub Account Switcher

Fixes `remote: Repository not found` when you use more than one GitHub account.

**Why it happens:** Git saves one GitHub login (in Windows Credential Manager, the
macOS Keychain, or a credential helper). When you clone a private repo that
belongs to your *other* account, Git signs in with the saved one. GitHub hides
private repos from accounts that can't access them, so it says "not found".

**How ghs fixes it:** each account gets its own SSH key and its own host alias
(`github.com-work`, `github.com-personal`, …). The repo URL then says which
account to use, so Git can't pick the wrong one. ghs also sets your commit
name/email per repo.

## Install

Needs **Node 18+** and **Git** (Git for Windows includes `ssh` and `ssh-keygen`).

```bash
cd github-switcher
npm link            # makes the `ghs` command available everywhere
```

No npm? Run it directly: `node path/to/ghs.js <command>`.

## Set up (once per account)

```bash
ghs add personal
ghs add work
```

For each one it creates a key, copies the public key to your clipboard and opens
GitHub's **New SSH key** page. **Sign in to GitHub as that account** in the
browser before pasting. Then check it:

```bash
ghs test work        # ✔ Connected to GitHub as <username>
```

## Daily use

```bash
ghs                                   # interactive menu
ghs clone https://github.com/acme/app.git work
ghs clone acme/app work               # shorthand works too
```

Already cloned a repo with the wrong account? Go into its folder and run:

```bash
ghs use work         # rewrites origin to the work account + sets commit identity
ghs status           # shows which account this repo uses
```

## All commands

| Command | What it does |
|---|---|
| `ghs` | Interactive menu |
| `ghs add [label]` | Add an account (new SSH key + host alias) |
| `ghs list` | List accounts |
| `ghs test [label]` | Show which GitHub user the key signs in as |
| `ghs clone <url> [label] [dir]` | Clone using an account |
| `ghs use [label] [remote]` | Switch the current repo to an account |
| `ghs status` | Show the current repo's account |
| `ghs key <label>` | Print and copy an account's public key |
| `ghs remove [label]` | Remove an account (key files are kept) |

## What it changes on your computer

- `~/.ssh/ghs_<label>` and `.pub` — one key per account
- `~/.ssh/config` — one clearly marked block per account (`# >>> ghs:<label>`);
  your other entries are left alone
- `~/.ghswitch/accounts.json` — your account list
- Per repo: `origin` URL and local `user.name` / `user.email`

## Troubleshooting

- **`ghs test` says a different username:** that public key was added to the
  wrong GitHub account. Remove it there and add it to the right one
  (`ghs key <label>` copies it again).
- **Still "Repository not found":** the account really doesn't have access. Ask
  the repo owner to invite it, or accept the pending invite on GitHub.
- **Company network blocks port 22:** add `Port 443` and change `HostName` to
  `ssh.github.com` inside that account's block in `~/.ssh/config`.
