# Relay cross-model evals

Eight seeded handoff cases for Relay's real modes: `synthesize`, `merge`, `debate`, and `relay`. Each case runs in both directions by default (`claude->grok` and `grok->claude`). Seeds are fixtures; only the model under test and the judge are called.

## Setup

```sh
export ANTHROPIC_API_KEY=...
export XAI_API_KEY=...
```

Defaults come from `src/lib/models.ts`: Claude `claude-fable-5-2`, Grok `grok-4.7`, judge `claude-opus-5-5`. Prompt text comes from `src/lib/prompts.ts`.

## Run

```sh
npm run eval:relay
node evals/relay/run-eval.mjs --dry-run
```

`--dry-run` parses all 8 cases, rebuilds each thread with Relay's prompt builders and `toProviderMessages` context rules, and checks that every `fixtures.pass` / `fixtures.fail` pair behaves as the code checkers expect. It does not call either API.

Useful flags:

```sh
node evals/relay/run-eval.mjs --cases=1,2
node evals/relay/run-eval.mjs --directions='claude->grok'
node evals/relay/run-eval.mjs --claude-model=claude-fable-5-2 --grok-model=grok-4.7
node evals/relay/run-eval.mjs --judge=claude-opus-5-5 --concurrency=4
node evals/relay/run-eval.mjs --out=evals/relay/results
```

Quote direction values in the shell so `>` is not treated as redirection. A live run prints a Markdown scorecard and writes `<timestamp>.json` plus `<timestamp>.md` under `evals/relay/results/`.

## Add a case

1. Append an object to `evals/relay/cases.json` with `id`, `number`, `mode`, `checks`, `question`, and `seeds`.
2. Modes: `synthesize`, `merge`, `debate-open`, `debate-reply`, `debate-synthesis`, `relay`.
3. If `checks` includes `code`, add `codeChecks` plus `fixtures.pass` and `fixtures.fail`.
4. If `checks` includes `judge`, add a `judgeRubric` that says exactly when to pass.
5. Re-run `node evals/relay/run-eval.mjs --dry-run`.
