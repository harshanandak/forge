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
account can access**. They can also read, create, move and replace files wherever your account has access. Sharing starts off. Check it with `forge mesh key`.

From the laptop, run `forge mesh list desk` for the desk's home folder or
`forge mesh list desk "My Documents"` for a folder under it. An entry without a
size is one the desk could not read. Quote `~` to
expand it on the desk. Absolute paths use the desk's path conventions.
Confirm `forge mesh files off` on the desk to stop file access immediately.

## Copy a file from another device

Run `forge mesh get desk "My Documents/notes.txt"` to save `notes.txt` in the current folder.
Give a local name or existing folder after the remote path. Use `--replace` to overwrite a file.
Without hard links, use `--replace` to copy anyway. Windows requires a disk that supports private access lists even with `--replace`.
If the file grows, Forge rereads the initial length and reports `grew: true` only if the bytes match.

## Send a file to another device

Run `forge mesh put desk notes.txt "My Documents/notes.txt"` from the laptop.
Give a file name on the desk, relative to its home or absolute. The parent folder must exist.
Use `--replace` to overwrite a file, including the target of an existing symbolic link.
Without hard links the desk requires `--replace` before it accepts file data.
Windows still requires private access lists, so FAT and exFAT are unsuitable even with `--replace`.
If the connection drops before the final request, a retry starts from the beginning.
If the final reply is lost, check the destination before trying again.
If the file was saved but the folder could not be synced, the result includes the destination path and a warning. A power cut could still lose the file.

## Copy or move a file on another device

Run `forge mesh copy desk notes.txt archive/notes.txt` or
`forge mesh move desk notes.txt archive/notes.txt`. Both names refer to files on
the desk. Relative paths start at its home folder. Give the full destination
file name and use `--replace` to overwrite. The same disk requirements as put apply.
Copy follows a source symlink. Move refuses one and removes the original only
after publishing the destination. If removal fails or the reply is lost, check
both paths with `forge mesh list desk` and `forge mesh list desk archive` before retrying.
A folder sync warning means a power cut could undo the change. Move still reports whether it removed the source. If removal is unconfirmed, check both paths before retrying.
