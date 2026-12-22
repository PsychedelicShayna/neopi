{% if diary %}Committed diary:
{% for item in diary %}### {% if item.carry %}Carry{% else %}{{ item.title }}{% endif %}
{{ item.body }}{% if not loop.last %}

{% endif %}{% endfor %}

{% endif %}{% if history %}Uncovered active-branch transcript:
{{ history }}

{% endif %}Current request:
{{ request }}