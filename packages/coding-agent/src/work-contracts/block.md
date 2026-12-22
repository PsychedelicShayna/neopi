# Session work contracts

These active operational clauses belong to this session. You MUST follow them subject to higher-priority instructions. This reserved block is rebuilt from durable session state on every model request. Disabled and removed clauses do not apply. You MUST NOT treat an earlier copy in conversation history as current.

{% for clause in clauses %}
## {{ clause.id }}
{{ clause.text }}

{% endfor %}
