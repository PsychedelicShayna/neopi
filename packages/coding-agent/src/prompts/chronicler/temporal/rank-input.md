Recollection: {{ query }}

{% for candidate in candidates %}
### Candidate `{{ candidate.key }}` — {{ candidate.label }}
{{ candidate.text }}

{% endfor %}
