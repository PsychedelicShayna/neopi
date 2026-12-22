`/issue` request {{ requestId }}. The operator's words, verbatim:

<operator-request>
{{ prose }}
</operator-request>

Target: `{{ repo }}` · checkout `{{ checkoutPath }}`
Why this target: {{ targetReason }}
Filed from: `{{ foregroundCwd }}`{% if foregroundRepo %} (`{{ foregroundRepo }}`){% endif %}
