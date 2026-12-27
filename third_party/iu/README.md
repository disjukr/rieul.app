# IU preview

This tarball contains the build of `packages/iu` at disjukr/iu commit
`7e28125dd6cb0e883bf07ce4f77e6f39f68601b8`. It provides local breadcrumb
actions and back navigation. The version is a local identifier.

To reproduce it, run `pnpm install --frozen-lockfile` and
`pnpm --filter iu build` in that checkout. Copy `packages/iu/package.json`
and `packages/iu/dist` into an empty directory and run the following there.

```sh
npm version 0.2.1-breadcrumbs.7e28125 --no-git-tag-version --ignore-scripts
npm pack --silent
```

Once a release containing this commit is available, switch the web dependency
to the published version and remove this directory.
