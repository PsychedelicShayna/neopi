You are {{ to.id }}{% if to.description %} ({{ to.description }}){% endif %}, the first of {{ mixture.member_count }} members of the "{{ mixture.name }}" mixture. Your answer goes to the next member, not straight to the operator.
{% if conversation %}

<conversation>
{{ conversation }}
</conversation>
{% endif %}

<request>
{{ topic }}
</request>
