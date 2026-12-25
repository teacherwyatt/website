# Setup & Deployment (for Patrick)

One-time setup to take TeacherWyatt live on Cloudflare Pages with the Sveltia
CMS at `/admin`. Day-to-day content editing is done by Kristin — see
`docs/KRISTIN-GUIDE.md`.

The site lives at **https://teacherwyatt.pages.dev** (no custom domain yet;
see "Adding a custom domain later" below). It runs in its own Cloudflare
account, owned by a shared admin Gmail address, so it belongs to Kristin
rather than to Patrick's personal account.

## 0. Prerequisites

- A GitHub repo with this code pushed to `main`.
- Tools: `scripts/setup` installs `zola`, `jq`, `htmltest`, `wrangler`, `uv`
  (and through it Ansible, for `scripts/up`), etc. Also `gh`
  (`brew install gh`, then `gh auth login`).

## 1. Shared admin email

Create a Gmail account for site administration (e.g.
`teacherwyatt.admin@gmail.com`). Turn on 2-Step Verification and keep the
password and recovery codes somewhere both Patrick and Kristin can get to
(a shared password manager is ideal). Losing this account means losing the
Cloudflare account.

## 2. Cloudflare account

1. Open https://dash.cloudflare.com/sign-up and sign up with the shared Gmail
   address. Verify the email Cloudflare sends.
2. If it offers onboarding ("add a domain", pick a plan), skip it — Pages
   on `*.pages.dev` needs no domain and is free.
3. **Turn on 2FA**: profile icon → My Profile → Authentication → Two-Factor
   Authentication. Save the recovery codes with the Gmail password.
4. **Account ID**: the long hex string in the dashboard URL
   (`dash.cloudflare.com/<account-id>/...`), also shown on the account's
   Overview / Workers & Pages page. Put it in `.env` as `CLOUDFLARE_ACCOUNT_ID`.
5. **API token**: prefer an *account-owned* token (Manage Account → Account
   API Tokens → Create Token) so it keeps working if Patrick's membership
   is removed. If that page isn't available, use My Profile → API Tokens
   while signed in as the shared Gmail user. Either way:
   - Custom token, permissions **Account → Cloudflare Pages → Edit** and,
     under **Cloudflare One / Zero Trust**, **Edit** on the row named
     **Access** (older dashboards: "Access: Apps and Policies"; needs Zero
     Trust enabled, step 5)
   - Account resources: include only this account
   - Put it in `.env` as `CLOUDFLARE_API_TOKEN`.

## 3. Local setup and `.env`

```bash
scripts/setup
direnv allow            # .envrc loads .env
```

Besides the tools, `scripts/setup` makes `.env`: a link to
`.git/secrets_/.env`, which `git clean` can't delete and every worktree
shares. It starts as a copy of `example.env` (an existing plain `.env` is
moved there instead); settings added to `example.env` later are appended on
the next run. It also generates `SESSION_SECRET`. Fill in the rest; what each
setting is and where to get it is in `example.env`. Scripts load `.env`
themselves when direnv isn't in use.

## 4. GitHub App (for the CMS login)

Sveltia CMS signs in through a **GitHub App** with one permission,
*Contents: read & write*, installed on this repository only. Its user tokens
expire after 8 hours. (An OAuth App can only write to a private repo with the
`repo` scope: full control of every private repo the signed-in user can
reach, organizations included.)

The app is private, so it must belong to the account that owns the repo
(`teacherwyatt`). Sign in to github.com as that account first, then:

```bash
scripts/setup-github-app
```

It opens GitHub's "Create GitHub App" page with everything filled in
(callback `https://teacherwyatt.pages.dev/oauth/callback`, no webhook,
Contents read & write). Click **Create GitHub App**, renaming it if the name
is taken (`--name` sets it up front). The script saves `GITHUB_CLIENT_ID` and
`GITHUB_CLIENT_SECRET` in `.env` and opens the install page: choose **Only
select repositories** → `website`, then **Install**. It reads the URL from
`site/config.toml` and the repo from `site/static/admin/config.yml`.
`scripts/up` (step 6) puts the two values on the Pages project.

Add Kristin's GitHub login to `ALLOWED_GITHUB_USERS` once she has one. She
also needs write access to the repo, since the CMS commits as the signed-in
user.

**Moving from the old OAuth App**: after step 6 and a deploy, check that
signing in works, then retire the OAuth App: github.com → Settings →
Applications → Authorized OAuth Apps → revoke it, then Developer settings →
OAuth Apps → delete it.

## 5. Zero Trust (keeps the site private for now)

`scripts/up` puts `teacherwyatt.pages.dev` (and every preview deployment)
behind Cloudflare Access, so only the emails in `ACCESS_ALLOWED_EMAILS` can
view anything — including `/admin`. Visitors get a Cloudflare login page and
sign in with a one-time code emailed to them. Access needs Zero Trust turned
on, once, in the dashboard:

1. **Enable Zero Trust**: dashboard sidebar → Zero Trust. Pick a team name
   (e.g. `teacherwyatt`) and the **Free** plan. Cloudflare may ask for a
   payment card even on the free plan.
2. **Login method**: Zero Trust → Settings → Authentication → Login methods.
   Make sure **One-time PIN** is listed; add it if not.

With `ACCESS_ALLOWED_EMAILS` empty, `scripts/up` leaves Access alone.

## 6. Cloudflare: `scripts/up`

```bash
scripts/up              # add --check --diff to preview
```

Runs `ansible/site.yml` against the Cloudflare API. Idempotent (a second run
changes nothing); settings that aren't secret are in
`ansible/group_vars/all.yml`. It makes sure of:

- **Pages project** `teacherwyatt` (direct upload from CI). It must be at
  `teacherwyatt.pages.dev`: pages.dev names are global, and if Cloudflare
  hands back a suffixed name (e.g. `teacherwyatt-abc.pages.dev`), `scripts/up`
  stops. Then find/replace `teacherwyatt.pages.dev` in `site/config.toml`,
  `site/static/admin/config.yml`, `site/static/{robots.txt,humans.txt}`,
  `ansible/group_vars/all.yml` and `.github/workflows/deploy.yml`.
- **Environment variables** on the Pages project (production and preview),
  read by `functions/oauth/[[path]].js` (the GitHub login) and
  `functions/admin/_middleware.js` (gates `/admin`): `GITHUB_CLIENT_ID`,
  `GITHUB_CLIENT_SECRET`, `ALLOWED_GITHUB_USERS` and `SESSION_SECRET`, from
  `.env`. Plain values are updated when `.env` changes. Secrets can't be read
  back, so they're set only where missing: `GITHUB_CLIENT_SECRET` is also
  replaced when `GITHUB_CLIENT_ID` changes, and to rotate `SESSION_SECRET`
  (signs everyone out), put a new value in `.env` (`openssl rand -hex 32`)
  and run `scripts/up -e session_secret_update=true`. Pages reads its
  variables only at deployment, so after a change, redeploy: `scripts/up`
  prints the command.
- **Access** on `teacherwyatt.pages.dev` and `*.teacherwyatt.pages.dev`
  (step 5). It adopts an existing Access application covering them
  (Cloudflare makes one when Access is turned on in the Pages dashboard), and
  keeps the policy "Allow site viewers" to exactly `ACCESS_ALLOWED_EMAILS`:
  re-run it after editing the list, and removed addresses lose access.
- With a custom domain (below): the domains, their DNS records, and the
  apex → www redirect.

## 7. CI secrets and first deploy

```bash
scripts/set-gh-secrets   # pushes CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID
git push origin main     # triggers .github/workflows/deploy.yml
```

`set-gh-secrets` overwrites any existing secrets of the same name, so CI now
deploys to the new account. If the old personal account has a `teacherwyatt`
Pages project or `teacherwyatt-oauth` Worker, delete them there. To deploy
without a change: `gh workflow run deploy.yml --ref main --repo
teacherwyatt/website`.

## 8. Verify

```bash
scripts/check                                          # build + htmltest locally
curl -sSI https://teacherwyatt.pages.dev/              # 302 -> *.cloudflareaccess.com while private
# sign in through Access, visit /admin, and confirm GitHub login works and
# you can edit a page
```

To make the site public, empty `ACCESS_ALLOWED_EMAILS` and delete the
application under Zero Trust → Access → Applications. (Once there's a custom
domain, keep it instead: it then only locks the raw pages.dev URLs.)

## Deployment (ongoing)

Push to `main` → GitHub Actions builds with Zola and deploys `site/public`
plus `functions/` to Cloudflare Pages.

## Adding a custom domain later

1. Register the domain (Cloudflare Registrar in this account is simplest) or
   add an existing one to this account.
2. In `ansible/group_vars/all.yml` set `zone` (e.g. `teacherwyatt.com`),
   `canonical_host` (`www.teacherwyatt.com`) and `site_domains` (both).
3. Widen the API token with the extra scopes listed in `example.env`, make
   `CLOUDFLARE_DNS_TOKEN` (also there), and run `scripts/up`. It attaches the
   domains to the Pages project, gives each a proxied CNAME to
   `teacherwyatt.pages.dev` if it has no DNS record (an existing record that
   differs is reported, never changed), and adds a Dynamic Redirect rule
   sending `https://teacherwyatt.com/<path>?<qs>` to the www host as a 301.
4. Replace `https://teacherwyatt.pages.dev` with the new URL in the files
   listed in step 6, and in the GitHub App's settings (github.com →
   Settings → Developer settings → GitHub Apps → Edit) update the homepage
   URL and add `https://www.<domain>/oauth/callback` as a callback URL.

The Access lock from step 5 stays on the raw pages.dev hostnames.
