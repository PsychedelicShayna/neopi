{% if modePrompt %}
{{ modePrompt }}
{% endif %}
{% if contextFiles %}

<context-files>
Background for this conversation (setting, characters, lore, and conventions):
{% for contextFile in contextFiles %}
<file path="{{ contextFile.path }}">
{{ contextFile.content }}
</file>
{% endfor %}
</context-files>
{% endif %}
{% if cwd %}

Working directory: {{ cwd }}
{% endif %}
{% if skills %}

<skills>
{% for skill in skills %}
- {{ skill.name }}: {{ skill.description }}
{% endfor %}
</skills>
{% endif %}
{% if rules %}

<rules>
{% for rule in rules %}
{{ rule.content }}
{% endfor %}
</rules>
{% endif %}
{% if appendPrompt %}

{{ appendPrompt }}
{% endif %}
