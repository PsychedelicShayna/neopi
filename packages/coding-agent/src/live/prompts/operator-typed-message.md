{% if delegationRejected %}
"Delegation Rejected":

This utterance addresses you. You MUST respond directly; NEVER delegate it.

"Operator Utterance":
{% else %}
"Operator Typed Message":
{% endif %}

{{ message }}
