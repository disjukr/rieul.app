# IU preview

This tarball contains the build of `packages/iu` at disjukr/iu commit
`dc6723e6337057c801176a6d6d4d107b2a29be59`. It reserves space around floating
panes for exterior resize targets. The version is a local identifier.

To reproduce it, run `pnpm install --frozen-lockfile` and
`pnpm --filter iu build` in that checkout. Copy `packages/iu/package.json`
and `packages/iu/dist` into an empty directory and run the following there.

```sh
npm version 0.2.1-gutter.dc6723e --no-git-tag-version --ignore-scripts
npm pack --silent
```

Once a release containing this commit is available, switch the web dependency
to the published version and remove this directory.
