{% for call in calls %}
- {{ call.name }}: {{ call.summary }}
{% endfor %}
