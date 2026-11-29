# Report command ownership

Forge reserves configured report nouns before it probes block sources. When a
configured block loses its source, the reservation lets the catalog report the
block's existing error and point to `config.show`. Command execution still
requires a captured, admitted block.

Report filing is unregistered. The filing policy requires built-in provenance,
block id `forge/report`, and the declared operation `report.create`. A rename or
CLI alias changes how to reach a command and carries no filing privileges.
