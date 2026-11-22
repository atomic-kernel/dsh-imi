# Acceptance tests

Scope: user-visible behavior across modules. Module unit tests live in
`tests/*.test.mjs` and `backends/<backend>/tests/`; they are owned by the
module devs and are not duplicated here.

## Run

```sh
# all acceptance (L3 real-chain is skipped by default)
node --test tests/acceptance/*.test.mjs

# real-chain smoke (opt-in; isolated DSH_HOME/profile, fake-tui, fake-gateway)
DSH_IMI_REAL_CHAIN=1 DSH_IMI_REAL_CHAIN_READY=1 \
  node --test tests/acceptance/real-chain.test.mjs
```

`npm test` includes acceptance; without the two env flags L3 reports skipped.

## Layout

- `tests/helpers/acceptance-clock.mjs` — deterministic virtual clock.
- `tests/helpers/acceptance-backend.mjs` — controllable `send` recorder.
- `tests/helpers/acceptance-context.mjs` — FakeCtx/FakeSession/FakeAgent.
- `tests/helpers/acceptance-events.mjs` — DSH-shaped event builders.
- `tests/helpers/acceptance-machine.mjs` — L1: machine + real presentation.
- `tests/helpers/acceptance-host.mjs` — L2: real session/interactions/input/
  output machine on fake host services.
- `tests/helpers/acceptance-asserts.mjs` — bubble/footer/order assertions.
- `tests/helpers/golden-texts.mjs` — single source of byte-exact user text.
- `tests/helpers/acceptance-real-chain.mjs` — L3 real dsh/fake-tui/fake-gateway smoke (opt-in only); includes `/preset` and a dsh-tui-shaped preset-patch row.

## Conventions

- L1/L2 never use real timers/sleeps; use `host.advance(ms)` / `host.settle()`. L3 uses bounded real waits.
- Never write the real `~/.dsh-imi` or `~/.dsh`; hosts use temp dirs and clean up.
- Assert on `send` call order, not physical delivery timing.
- UB paths only assert that the designed action happened (fail-closed, no
  retry, no forged result); do not lock post-UB text order.
- Add new fixed user text to `golden-texts.mjs`, not inline in a test.
