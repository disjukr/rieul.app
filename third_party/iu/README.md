# IU preview

This tarball contains the build of `packages/iu` at disjukr/iu commit
`d1a93fb0ef96124ad02485ca59dec88e132d7a90`. It includes breadcrumb actions,
back navigation and the shared card hover border. The version is a local identifier.

To reproduce it, run `pnpm install --frozen-lockfile` and
`pnpm --filter iu build` in that checkout. Copy `packages/iu/package.json`
and `packages/iu/dist` into an empty directory and run the following there.

```sh
npm version 0.2.1-card.d1a93fb --no-git-tag-version --ignore-scripts
npm pack --silent
```

Once a release containing this commit is available, switch the web dependency
to the published version and remove this directory.
