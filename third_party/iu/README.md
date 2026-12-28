# IU preview

This tarball contains the build of `packages/iu` at disjukr/iu commit
`4dc9765d9fb1ee3f896fac16d9f434513e6f0329`. It adds title bar dragging and
transparent floating frames to DockLayout. The version is a local identifier.

To reproduce it, run `pnpm install --frozen-lockfile` and
`pnpm --filter iu build` in that checkout. Copy `packages/iu/package.json`
and `packages/iu/dist` into an empty directory and run the following there.

```sh
npm version 0.2.1-dock.4dc9765 --no-git-tag-version --ignore-scripts
npm pack --silent
```

Once a release containing this commit is available, switch the web dependency
to the published version and remove this directory.
