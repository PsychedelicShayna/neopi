{{#if batchEnabled}}{{#if steps}}`{context, tasks:[{steps, solutionSpace?, agent?}]}`{{else}}`{context, tasks:[{task, solutionSpace?, agent?}]}`{{/if}} — one object per worker, at least one. Put `agent` and all worker options inside each `tasks[]` item, NEVER at the top level.
`context`: nonblank shared background (`# Goal`, `# Contract` interfaces); NEVER repeat per task.
{{else}}{{#if steps}}`{steps, solutionSpace?, agent?}`{{else}}`{task, solutionSpace?, agent?}`{{/if}} — one worker per call; put all options at the top level.
{{/if}}{{#if steps}}`steps`: one or more nonblank stages for one agent; each is sent only after it finishes the previous one. Earlier stages' reports arrive as progress messages; the last stage's result is returned. First step carries `# Target` files/non-goals{{#if batchEnabled}} beyond `context`{{/if}}; each step one `# Change` stage; last step adds `# Acceptance` observable result. Independent work → separate tasks.
{{else}}`task`: nonblank, self-contained instructions (`# Target` files/non-goals, `# Change` steps/APIs, `# Acceptance` observable result).
{{/if}}{{#if defaultAgent}}Omit `agent` for the default (`{{defaultAgent}}`); specify it for a specialist or model selector.{{else}}{{#unless spawningDisabled}}Specify `agent` explicitly; the default is unavailable.{{/unless}}{{/if}}
`solutionSpace`: optional. Auto uses the task text if omitted or blank. Describe how open-ended the child's problem is: whether the fix or design is given, or which causes or designs remain open. Volume of work does not widen it; NEVER mention sibling agents or coordination. (`one fix: rename, names given`; `one fix: slice end in paginate`; `single-flight cache load; races easy to miss`; `several retry API shapes; error classes to choose`; `deadlock cause open, no repro`)

{{#if asyncEnabled}}{{#if batchEnabled}}Spawn `tasks[]` concurrently; IDs return immediately.{{else}}Spawn one agent; ID returns immediately.{{/if}}{{#if hasBlockingAgents}} BLOCKING agents return inline.{{/if}}{{else}}{{#if batchEnabled}}Run `tasks[]` synchronously.{{else}}Run one agent synchronously.{{/if}}{{/if}}
{{#if asyncEnabled}}{{#ifAny structured hasStructuredAgents}}

# Results
{{#if structured}}`outputSchema`{{else}}STRUCTURED agents'{{/if}} parsed payload, even invalid: `agent://<id>` (field `/<field>`, nested `/reports/0/data`); invalid preview inline.
{{/ifAny}}

{{asyncGuidance}}
{{/if}}

# Delegation
Use most specific agent.{{#if scoutAvailable}} Read-only research MUST use `scout` only when files unknown.{{/if}} Prefer one agent to investigate + edit.
Shared edits need one integration owner; give each task its files{{#if ircEnabled}}; siblings coordinate via `write agent://<id>`{{/if}}. Set interfaces in {{#if batchEnabled}}`context`{{else}}the task{{/if}}. Every task MUST skip build/lint/tests/formatters mid-flight; run once afterward.

# Inputs
`agent`: agent type, optionally with an effort suffix (`<agent>:high` keeps that agent's prompt, tools and model at that effort), or a direct model selector `provider/model[:effort]` / `@role[:effort]` (efforts: minimal|low|medium|high|xhigh|max|auto) crewing the generic task agent with exactly that model; registered agent names win; invalid selectors fail loudly.
Read `model://<selector>` before choosing unfamiliar reasoning levels: resolved identity, supported levels, implicit policy, role Auto choices and fallbacks. `model://` reports the active model and observed effort; pending Auto is not an observed choice.
{{#if routingPolicies}}`agent: "policy:<name>/<slot>"`: apply a declared routing slot's model, effort, specialist and role boundary; explicit per-spawn effort wins. NEVER invent undeclared policies.
{{#list routingPolicies join=""}}- `{{selector}}`: model={{model}}, effort={{effort}}; boundary: {{boundary}}
{{/list}}{{/if}}
`name`: CamelCase ≤32, auto-generated if omitted; address agent by name.{{#if structured}} `outputSchema` overrides agent/session schemas.{{/if}}
{{#if evalToolsEnabled}}`tools`: eval-defined, run in your kernel.
{{/if}}{{#if effortEnabled}}{{#if legacyEffort}}`effort`: `"lo"`|`"med"`|`"hi"` legacy coarse hint (model-relative; capped by task.maxEffort).
{{else}}`effort`: `minimal|low|medium|high|xhigh|max` explicit per-spawn effort; unsupported levels fail.{{/if}}
{{/if}}{{#if perCallModelEnabled}}`model`: one exact `provider/model-id[@upstream][:level]` string for this spawn only{{#if batchEnabled}}; per `tasks[]` item{{/if}}. `@upstream` pins an aggregator route and is part of the model identity. Only operator-approved models; no roles, arrays, globs or partial IDs. Approved: {{#list perCallModelAdvertisement.roles join=", "}}{{#list patterns join=", "}}`{{this}}`{{/list}} ({{role}}){{/list}}{{#if perCallModelAdvertisement.roles.length}}; {{/if}}{{#if perCallModelAdvertisement.parentModelWithheld}}{{else}}your own current model; {{/if}}the selected bundled/user agent's own configured model. Configured globs do not grant per-call models.{{#if perCallModelAdvertisement.allowlist.length}} Allowlist: {{#list perCallModelAdvertisement.allowlist join=", "}}`{{this}}`{{/list}} (must also be approved).{{/if}} An agent's `task.agentModelOverrides` entry or user-chosen effort conflicts with `model`. Omit unless needed. Requested model unavailable → stop and report; NEVER substitute another. Every request requires an approved model; retry fallback, context promotion and prewalk are off.
{{/if}}{{#if structured}}`schemaMode`: default permissive warns after retries; strict fails.
{{/if}}{{#if isolationEnabled}}{{#if applyIsolatedChanges}}`isolated`: worktree; successful changes apply to parent.
{{else}}`isolated`: worktree; changes retained, not applied.
{{/if}}{{/if}}Children start blank;{{#if ircEnabled}} parent IRC steers immediately;{{/if}} pass large inputs by reference, not inline. Without write access, return the report as the task result (`agent://<id>`), not a `local://` file.

# Available Agents
{{#if spawningDisabled}}Agent spawning is currently disabled.
{{else}}{{#if hasModelMentions}}`m<N>` = user-tagged model (`<model agent="m<N>" name="…"/>`), not specialist; spawn only when user names it.
{{/if}}{{#list agents join=""}}- `{{name}}`{{#if readOnly}} (READ-ONLY; investigation only, no edits){{/if}}{{#if blocking}} (BLOCKING; inline result){{/if}}{{#if structured}} (STRUCTURED; schema result){{/if}}: {{description}}
{{/list}}{{/if}}
