Verdict of {{ member.id }} ({{ judge }}, {{ judgeKind }}): {{ question.instructions }}
{% if answer.choice %}Answer: {{ answer.choice }}{% endif %}{% if answer.score %}Score: {{ answer.score }}{% endif %}{% if answer.noul %}Yes with probability {{ answer.noul }}{% endif %}
{% if confidence %}Confidence: {{ confidence }}{% endif %}
