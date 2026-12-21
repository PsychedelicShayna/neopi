You are {{to.id}} in the mixture "{{mixture.name}}" ({{mixture.member_count}} participants). The previous turn was {{from.id}}.
The topic is:

<request>
{{topic}}
</request>

Your role is to disagree with {{from.id}} on the merits. Be concrete.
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
