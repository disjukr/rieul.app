# IU preview

This tarball contains the build of `packages/iu` at disjukr/iu commit
`f07ac261d4734e94395b0f93cf6012e7c2add0a9`. It supports resizing floating
panes from every edge and rounded corner. The version is a local identifier.

To reproduce it, run `pnpm install --frozen-lockfile` and
`pnpm --filter iu build` in that checkout. Copy `packages/iu/package.json`
and `packages/iu/dist` into an empty directory and run the following there.

```sh
npm version 0.2.1-edges.f07ac26 --no-git-tag-version --ignore-scripts
npm pack --silent
```

Once a release containing this commit is available, switch the web dependency
to the published version and remove this directory.
