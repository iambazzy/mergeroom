# Contributing

Bug reports, failing fuzz seeds and pull requests are welcome.

```bash
npm install
npm run typecheck
npm test            # unit, fuzz, crash and browser tests (~15 s)
```

Browser tests use Chromium. If none is installed they are skipped locally; run
`npx playwright install chromium` to enable them.

Ground rules

- The source is TypeScript that Node runs directly: no enums, no parameter properties, and
  imports end in `.ts`. `npm run typecheck` enforces it.
- A change to anything in `src/core` needs a fuzz test that fails without it. The convergence
  tests in `test/convergence.test.ts` take a seed, so a failure is reproducible.
- A change to the log format in `src/server/store.ts` needs a recovery test in `test/store.test.ts`
  or `test/crash.test.ts`.
