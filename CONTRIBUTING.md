# Contributing

Thanks for looking. This project is early and maintained by one person, so please open an issue before a large change.

## Ground rules

- **Security issues:** report privately (see [SECURITY.md](SECURITY.md)), not in an issue.
- **No secrets or real data, ever.** Use `example.com`/`.example` emails and obviously fake phone numbers in tests and
  fixtures. Never commit `.env`.
- **Tests with every behaviour change or bug fix**, including a regression test. Don't weaken or skip a test to make it
  pass.
- **Keep the booking path free of AI.** Tokens, times and confirmations come from the database (`bookSlot()`).
- **Tenant scoping:** every tenant query is scoped by a server-established business id; add a case to
  `tests/isolation.test.ts` for each new tenant route.
- **Schema changes:** add a new numbered migration; never edit an applied one.
- **Truthful status:** never write that a booking, message or call happened unless the code or provider confirmed it, and
  never present mock output as live.
- Avoid new dependencies unless clearly worth their maintenance and security cost.

## Workflow

```bash
npm ci && npm run setup:local
npm run verify    # type check, tests, build, post-build checks: run before opening a pull request
```

Branch from `main`, keep changes small and focused, describe what you ran and what you did not.
