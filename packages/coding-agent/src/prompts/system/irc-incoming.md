<irc>
Incoming IRC message from {{#if remotePrimary}}primary agent{{else}}agent{{/if}} `{{from}}`{{#if remoteSessionId}} in peer session `{{remoteSessionId}}`{{/if}}{{#if replyTo}} (reply to {{replyTo}}){{/if}}{{#if progress}}{{#if remoteSessionId}} (progress; no reply requested){{else}} (progress; its reply follows later){{/if}}{{/if}}:

{{message}}

{{#if interrupting}}Sent while waiting/working. Active interruptible wait stopped early for immediate reading.{{/if}}

{{#if remoteSessionId}}
{{#unless progress}}If a response is expected, reply via `irc` (`op: "send", session: "{{remoteSessionId}}", to: "{{from}}", message: "…"`). Keep the `session` field; `to` alone addresses a local peer. No one replies on your behalf.{{/unless}}
{{else}}
{{#unless progress}}If response expected, reply via `irc` (`op: "send", to: "{{from}}", message: "…"`) or `write` (`path: "agent://{{from}}"`, `content: "…"`), whichever is available. {{#if relayOnStop}}Otherwise what you `yield` or say last this turn is delivered to `{{from}}` when you stop.{{else}}You may finish your current step first. No one replies on your behalf.{{/if}} A progress note uses `progress: true` or `agent://{{from}}?progress`, so `{{from}}` keeps waiting for the answer.{{/unless}}
{{/if}}
</irc>
