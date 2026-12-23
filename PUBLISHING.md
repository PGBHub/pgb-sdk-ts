# Publishing

Package: **@pgbhub/sdk** (npm). Run these after this change is merged to `main`; publishing is the owner's step.

## Once

1. Create the npm organisation `pgbhub` (npmjs.com, "Add organization"). The scope `@pgbhub` belongs to whoever creates it.
2. Turn on two-factor authentication for the account.

## Publish

```bash
git checkout main && git pull
npm login
npm ci
npm test
npm pack --dry-run        # check the file list
npm publish --access public
npm view @pgbhub/sdk version
```

Later releases can use the release workflow instead: add an `NPM_TOKEN` repository secret, then
`git tag v0.4.1 && git push origin v0.4.1` (the tag must match `package.json`).

The unscoped npm name `pgbhub` is not used by this package. Consider registering it too as an empty placeholder, so
nobody else can take a name that looks official.

## Afterwards

The Console names this package only once it is listed as published: in `pgb-cloud`, add `"js"` to `PUBLISHED` in
`app/core/published_packages.py` (or set `PGB_PUBLISHED_PACKAGES` to include `js` on the fleet).
