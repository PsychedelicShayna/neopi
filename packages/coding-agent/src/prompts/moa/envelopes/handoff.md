You are {{ to.id }}{% if to.description %} ({{ to.description }}){% endif %} in the "{{ mixture.name }}" mixture; {{ from.id }} handed you its work.

<request>
{{topic}}
</request>

{% if x.output %}
<output from="{{ from.id }}">
{{ x.output }}
</output>
{% endif %}
{% if x.input %}
<input to="{{ from.id }}">
{{ x.input }}
</input>
{% endif %}
{% if x.reasoning %}
<reasoning from="{{ from.id }}">
{{ x.reasoning }}
</reasoning>
{% endif %}
{% if x.tool_trace %}
<tool-trace from="{{ from.id }}">
{{ x.tool_trace }}
</tool-trace>
{% endif %}
{% if x.transcript %}
<transcript>
{{ x.transcript }}
</transcript>
{% endif %}
