# Connect your own devices

One of your devices can ask another whether it is up, which Forge build it
runs and how loaded it is, and can copy the files you offer it. They talk
directly, with no cloud. The commands work in any folder.

## Name this device

`forge mesh key --name desk --role hub` makes the key the first time and shows
the name, role, public key and a `trustCommand` for your other devices. Later,
`forge mesh key` shows them again. The role is `worker` unless you give one.

## Listen

`forge mesh listen --port 4820` answers the devices you trust until you press
Ctrl-C or close the terminal. It accepts connections on 127.0.0.1 only. Changes
to trusted devices take effect while it runs.

Run `forge mesh untrust laptop` and confirm in the terminal to remove the
laptop's key and route from this device and close its incoming connections.
The laptop's own settings stay unchanged.

## Files

While `forge mesh listen` runs, a trusted device can copy a file that a block
on this device offered to it by name. This kind of transfer needs
the same block and the same Forge project on both devices, and a file of at
most 16 MiB. It ends when you withdraw the offer, run `forge mesh untrust`,
take back the block's permission to share, or stop listening. Copies the other
device already made stay there. The question `forge mesh trust` asks says this
too, because trusting a device allows both status and files.

## Two devices over SSH

The laptop asks; the desk answers. The laptop must already reach the desk with
this check, which prints nothing and asks nothing:
`ssh -F none -o BatchMode=yes -o IdentitiesOnly=yes me@desk.example true`.
Forge ignores `~/.ssh/config`, so use a real host name or address.

1. Desk: `forge mesh key --name desk --role hub`
2. Laptop: `forge mesh key --name laptop --role worker`
3. Desk: run the laptop's `trustCommand` in a terminal, then type the
   confirmation it shows. An agent cannot do this.
4. Laptop: run the desk's `trustCommand` with the route added:
   `forge mesh trust desk --role hub --key <key> --ssh me@desk.example --port 4820`
5. Desk: `forge mesh listen --port 4820`
6. Laptop: `forge mesh status desk --json`

`--ssh-port` and `--known-hosts` change the SSH port and the known hosts file.
`--lan` and `--tailscale` only work if something on the other device forwards
that port to 127.0.0.1. Forge keeps an existing entry unless you add
`--replace`.

If the other device cannot be reached, the error lists the routes tried.
`PEER_IDENTITY_MISMATCH` means another key answered: compare both keys.
`AUTH_FORBIDDEN` means the other device does not trust this one.

## List folders on another device

Upgrade Forge and restart the listener on every device before turning this on.
On the desk, confirm `forge mesh files on` in a terminal. All trusted devices
can then see names, kinds, sizes and modification times in **any folder your
account can access**. They can read, create and replace files anywhere your account can. Sharing starts off.
Check it with `forge mesh key`.

From the laptop, run `forge mesh list desk` for the desk's home folder or
`forge mesh list desk "My Documents"` for a folder under it. An entry without a
size is one the desk could not read. Quote `~` to
expand it on the desk. Absolute paths use the desk's path conventions.
Confirm `forge mesh files off` to stop listing and copying immediately.

You or your agent can run `forge mesh get desk "My Documents/notes.txt"`
to save `notes.txt` in the current folder. You can append a name or folder.
Use `--replace` to overwrite a file or copy without hard links. Windows always
requires a disk that supports private access lists.
Dropped links restart the copy. Forge checks the byte count and SHA-256
before saving. Changes in size or modification time stop the copy. Replacing
the path leaves the opened file in use. Coarse clocks, restored timestamps,
memory maps or cached network metadata can hide same-size edits. Generated
files under `/proc` can mix moments.

You or your agent can run `forge mesh put desk notes.txt "My Documents/notes.txt"`
to send a file. Give a file name under the remote home or an absolute path.
The parent folder must exist. The same verification and disk rules apply.
Use `--replace` to overwrite an existing file. If the final reply is lost,
the file may already be saved. Check the destination before trying again.
