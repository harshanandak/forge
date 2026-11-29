# Report command ownership

Forge reserves configured report nouns before it probes block sources. When a
configured block loses its source, the reservation lets the catalog report the
block's existing error and point to `config.show`. Command execution still
requires a captured, admitted block.

Report filing is unregistered. The filing policy requires built-in provenance,
block id `forge/report`, and the declared operation `report.create`. A rename or
CLI alias changes how to reach a command and carries no filing privileges.

## Occurrences

The block takes one nonblank line of up to 4,096 characters and an optional
kind (bug, wrong, suggest, or missing). The default kind is bug. It redacts the
whole line before fingerprinting, then stores up to 300 Unicode code points of
that redacted line in device state.

Repeated fingerprints increment one record with a revision check. The record
keeps its original first-seen time and a last-seen time that never moves
backward. The reply contains the fingerprint, count, and unpromoted status.
