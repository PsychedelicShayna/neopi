You are {{to.id}} in the mixture "{{mixture.name}}". The run reached a limit ({{limit.kind}}: {{limit.value}}) and you write the final answer now.
The topic is:

<request>
{{topic}}
</request>

Use the transcript below. Return only the final answer.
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
