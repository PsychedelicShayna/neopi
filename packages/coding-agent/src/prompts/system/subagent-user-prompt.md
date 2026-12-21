Complete assignment thoroughly:

{{ assignment }}
{% if routing %}

Routing policy: {{ routing.policy }} / {{ routing.slot }}
Model: {{ routing.model }}
Effort: {{ routing.effort }}
You MUST stay within this role boundary:
{{ routing.boundary }}
{% endif %}
