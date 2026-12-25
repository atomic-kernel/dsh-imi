# Acceptance tests

Scope: user-visible behavior across modules. Module unit tests live in
`tests/*.test.ts` and `backends/<backend>/tests/`; they are owned by the
module devs and are not duplicated here.

## Run

```sh
# all acceptance (L1/L2 on fake host services; no real dsh process is started)
node --import tsx/esm --test tests/acceptance/*.test.ts
```

`npm test` includes acceptance. Tests that boot a real DSH profile live in
`tests/l4` (`npm run test:l4`).

## Layout

- `tests/helpers/acceptance-clock.ts` — deterministic virtual clock.
- `tests/helpers/acceptance-backend.ts` — controllable `send` recorder.
- `tests/helpers/acceptance-context.ts` — FakeCtx/FakeSession/FakeAgent.
- `tests/helpers/acceptance-events.ts` — DSH-shaped event builders.
- `tests/helpers/acceptance-machine.ts` — L1: machine + real presentation.
- `tests/helpers/acceptance-host.ts` — L2: real session/interactions/input/
  output machine on fake host services.
- `tests/helpers/acceptance-asserts.ts` — bubble/footer/order assertions.
- `tests/helpers/golden-texts.ts` — single source of byte-exact user text.

Tests are TypeScript run from source by tsx; runtime values come from `dist/`
(`npm run build` first), types are `import type` from the `src/` tree.
`npm run typecheck:test` covers these files.

## Conventions

- L1/L2 never use real timers/sleeps; use `host.advance(ms)` / `host.settle()`.
- Never write the real `~/.dsh-imi` or `~/.dsh`; hosts use temp dirs and clean up.
- Assert on `send` call order, not physical delivery timing.
- UB paths only assert that the designed action happened (fail-closed, no
  retry, no forged result); do not lock post-UB text order.
- Add new fixed user text to `golden-texts.ts`, not inline in a test.
