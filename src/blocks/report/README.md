# Report command ownership

Forge reserves configured report nouns before it probes block sources. When a
configured block loses its source, the reservation lets the catalog report the
block's existing error and point to `config.show`. Command execution still
requires a captured, admitted block.

The installed report command is available by default with valid or absent project
configuration. Repair invalid configuration before using the default command.
The filing policy requires built-in provenance,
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

## Device state

Built-in reports are stored in the device namespace `~builtin/forge-report-v1`.
Ordinary state handlers in admitted path or package copies of `forge/report` use
their captured digest's namespace and cannot access the built-in filing host.
Existing rows in the former `forge/report` namespace are left in place.

Report context records the Forge version, operating system, and whether filing
used the CLI or MCP. The stored summary is redacted before it is clipped. File
a short description and keep private details out of the message.
