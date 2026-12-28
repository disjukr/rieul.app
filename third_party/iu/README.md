# IU preview

This tarball contains the build of `packages/iu` at disjukr/iu commit
`49f63eaa2f76f88283b608a9b65d3062598b7814`. It places the invisible resize
target outside floating panes. The version is a local identifier.

To reproduce it, run `pnpm install --frozen-lockfile` and
`pnpm --filter iu build` in that checkout. Copy `packages/iu/package.json`
and `packages/iu/dist` into an empty directory and run the following there.

```sh
npm version 0.2.1-resize.49f63ea --no-git-tag-version --ignore-scripts
npm pack --silent
```

Once a release containing this commit is available, switch the web dependency
to the published version and remove this directory.
