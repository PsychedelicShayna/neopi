Operator description:
{{ description }}

Selected reference prompts:
{% for reference2 in references %}
## {{ reference2.label }}
{{ reference2.instructions }}

{% endfor %}
