## Launch profile: {{ name }}

The user selected these persistent memory sources at launch. They are preloaded background context, not new user requests. Current user instructions and observed facts take precedence over stale memory.
{% for source2 in sources %}

### Memory source: {{ source2.path }}

{{ source2.content }}
{% endfor %}
