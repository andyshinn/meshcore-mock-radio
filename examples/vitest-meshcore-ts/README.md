# Vitest + meshcore-ts

[`session.test.ts`](session.test.ts) drives a real `@andyshinn/meshcore-ts` `MeshCoreSession` through the mock
with the `/vitest` fixtures:

- `world`, `radio` and `transport` fixtures (fresh per test, stopped afterwards);
- `clock: 'vitest'`, so meshcore-ts's timers and the mock's share Vitest's fake timeline;
- the matchers `toHaveReceivedCommand`, `toHavePushed` and `toHaveSentOnAir`;
- on failure, the decoded frame log and on-air log are appended to the error.

Run it from the repository root: `pnpm exec vitest run --config examples/vitest.config.ts vitest-meshcore-ts`.
In your own project, import from `@andyshinn/meshcore-mock-radio/vitest` instead of `../../src/…`.
