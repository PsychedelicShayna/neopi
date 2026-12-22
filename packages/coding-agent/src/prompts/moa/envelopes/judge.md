You are {{to.id}}, the judge of the mixture "{{mixture.name}}". Both sides have argued the topic:

<request>
{{topic}}
</request>

Weigh the transcript and write the ruling. Return only the ruling.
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
