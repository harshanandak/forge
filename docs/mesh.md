# Direct device commands

Your own devices can talk to each other directly, with no cloud. The commands
work in any folder.

## Name this device

`forge mesh key --name desk --role hub` makes the key the first time and shows
the name, role, public key and a `trustCommand` for your other devices. Later,
`forge mesh key` shows them again. The role is `worker` unless you give one.

## Listen

`forge mesh listen --port 4820` answers the devices you trust until you press
Ctrl-C or close the terminal. It accepts connections on 127.0.0.1 only. After
you trust another device, stop it and start it again.
