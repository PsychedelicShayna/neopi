Node: {{ label }} (`{{ key }}`, {{ level }}, {{ atomCount }} atoms)
Period: {{ localStart }} – {{ localEnd }}
Projects: {{ projects }}

The children below are the only evidence. Each is either a lower summary or an enumeration of atoms.

{% for item in children %}
### Child `{{ item.key }}` — {{ item.label }}
Period: {{ item.localStart }} – {{ item.localEnd }} · {{ item.atomCount }} atoms · projects: {{ item.projects }}

{{ item.text }}

{% endfor %}
