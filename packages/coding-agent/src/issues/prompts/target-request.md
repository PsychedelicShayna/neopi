`/issue` request {{ requestId }}. The operator's words, verbatim:

<operator-request>
{{ prose }}
</operator-request>

Foreground: {% if foregroundRepo %}`{{ foregroundRepo }}` checkout `{{ foregroundCwd }}`{% else %}`{{ foregroundCwd }}` (no GitHub repository){% endif %}

<inventory>
{% for repository2 in repositories %}
- `{{ repository2.repo }}`{% if repository2.description %} — {{ repository2.description }}{% endif %}{% if repository2.flags %} [{{ repository2.flags }}]{% endif %}{% if repository2.checkouts %} · checkouts: {{ repository2.checkouts }}{% else %} · no local checkout{% endif %}
{% endfor %}
</inventory>
{% if warnings %}

Inventory warnings:
{% for warning in warnings %}
- {{ warning }}
{% endfor %}
{% endif %}
