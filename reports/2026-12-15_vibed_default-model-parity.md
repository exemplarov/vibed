# 2026-12-15 — vibed: default model follows the v2.5 TUI (spec/012 §6)

The composer's model menu offered *Default — qwen4-35b-a3b-uncensored* while
the OpenCode TUI (v2.5.1) started sessions on GLM-5.4, the `model` set in
`~/.config/opencode/opencode.json`. Not just a label: the Default option's
value is what `POST /api/session` sends as `model`, so every session started
from vibed was pinned to the stale entry. Unreleased; working tree committed.
Spec: `spec/012-opencode-v2.2-alignment.md` §6.

## Why they disagreed

| Resolver | Order (v2.5.1) | On this machine |
| --- | --- | --- |
| TUI, new session | remembered per location+agent (in-memory) → current agent's `model` → **config `model`** (config chain, last document wins) → `model.json` `recent[]`, first entry still listed → first listed | **GLM-5.4** (config wins) |
| Server `/api/model/default` | config → last-updated session's model in the location → first available; the agent's `model` is applied at session time | **GLM-5.4** |
| vibed (before) | `model.json` `recent[0]` → server default | **qwen** |

`recent[0]` was `lmstudio/qwen4-35b-a3b-uncensored`, written on Dec 14 02:07
— the last time a model was *picked explicitly* in the TUI; the TUI only
writes `recent` on an explicit pick, so it sat untouched while every session
ran on the config model. vibed's order had been copied from the v2.2 TUI,
where last-used came first. Both the TUI chain and the server's `Model.default`
were read from the shipped v2.5.1 binary (`@opencode/cli/bin/opencode.exe`).

## What changed

| Area | Change | Where |
| --- | --- | --- |
| Resolution | `resolveDefaultModelRef({chain, serverDefault, models, state})` — pure, the TUI's order: config model → first *listed* `recent` entry → server default. Candidates missing from `/api/model` are skipped like the TUI does; the variant is the one last picked for the model (TUI state), else the config's, kept only while the model offers it | `main.js` helpers |
| Client calls | `resolveDefaultModel(directory, driver, models)` fetches the config chain and the server default in parallel; `loadModels` shares its one `/api/model` request with the availability check. Servers without `/api/config` degrade to last-used → server default | `main.js` plugin + `loadModels` |
| State | `readModelSelectionState()` returns the raw `recent`/`variant` state instead of only `recent[0]` | `main.js` plugin |
| Docs | README "Model selector" bullet; spec/012 §6 with the known gap below | `README.md`, `spec/012` |
| Test | Smoke check for the scenario: config GLM vs stale `recent[0]` qwen → GLM; no config → last-used (unlisted first entry skipped, persisted variant kept); unlisted config model skipped; nothing → null | `scripts/dashboard-smoke.js` |

## Verification

- `node --check main.js` ok; `node scripts/dashboard-smoke.js` 51/51 (50 + 1).
- Live: against the running v2.5.1 server and the real `model.json`, the
  function resolves `zai-coding-plan/glm-5.4`; with the config model removed
  from the inputs it resolves `lmstudio/qwen4-35b-a3b-uncensored` — matching
  what the TUI shows in each case.

## Known gap (unchanged, follow-up)

Default still sends an explicit `model` at creation, so an agent's own
`model` is overridden when Default is selected together with that agent — the
TUI would use the agent's model. Fix: send no model for Default (the server
applies agent → config itself) and pin only the TUI-state `recent` case.
