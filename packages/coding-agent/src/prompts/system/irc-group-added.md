You were added to IRC group {{ group }}. Message its members with `irc` (`op: "send"`, `group: "{{ group }}"`) or, as the operator, `/irc #{{ group }} <message>`.{% if verbose %}

Room messages go to the room's eligible members. Use `@Name` for a specific member or `@everyone` to address the whole room; ordinary room conversation does not require a reply. Muting a room pauses both receiving from and sending to it without leaving. An explicit IRC broadcast addresses `everyone`; use a direct IRC message for just one peer. Use `irc` for messaging agents and `write` for files. No response to this invitation is expected.
{% endif %}
