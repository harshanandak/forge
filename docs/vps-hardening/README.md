# VPS hardening templates for self-hosted Forge agents

Templates and a checklist for hardening a Linux server that runs Forge agents and Docker. These files live outside the published npm package (`package.json` `files` excludes `docs/vps-hardening/`). Nothing in this directory is applied automatically.

Replace every placeholder before loading:

- `eth0` -> your server's public network interface
- `22` -> your SSH port
- `192.0.2.0/24` / `2001:db8::/32` -> your trusted IPv4/IPv6 management prefixes (if restricting SSH by source)
- `192.0.2.10` / `2001:db8::10` -> your server's public IPv4/IPv6 address during remote checks
- `admin` -> your non-root SSH account name

## Files

| File                                               | Target path on the server                        | Purpose                                                                                                                                                         |
| -------------------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [forge-vps.nft](forge-vps.nft)                     | `/etc/nftables.d/forge-vps.nft`                  | Dual-stack `inet` nftables firewall with default-drop `input` and `forward` policies that still filters Docker-published ports without flushing Docker's tables |
| [00-forge-hardening.conf](00-forge-hardening.conf) | `/etc/ssh/sshd_config.d/00-forge-hardening.conf` | OpenSSH server drop-in enforcing key-only login, no root password login, and tighter auth limits                                                                |

## How the firewall template works

- **No `flush ruleset`.** `flush ruleset` clears every table on the host, including tables owned by Docker. The template replaces only its own `table inet forge_vps` via `add table` + `delete table` inside the same atomic `nft -f` transaction (on nftables 1.0.7+, `destroy table inet forge_vps` does the same in one line). See [nft(8)](https://www.netfilter.org/projects/nftables/manpage.html) and [Atomic rule replacement](https://wiki.nftables.org/wiki-nftables/index.php/Atomic_rule_replacement).
- **Filtering Docker-published ports.** Docker rewrites incoming packet destinations in `prerouting` (DNAT) before the `forward` hook runs, so matching `tcp dport` inspects the container port instead of the host port. Matching `ct original protocol` and `ct original proto-dst` checks the pre-DNAT protocol and published host port for both IPv4 and IPv6. See [Matching connection tracking stateful information](https://wiki.nftables.org/wiki-nftables/index.php/Matching_connection_tracking_stateful_information) and [Docker packet filtering and firewalls](https://docs.docker.com/engine/network/packet-filtering-firewalls/).
- **Coexisting with Docker.** In nftables, every base chain registered on a hook evaluates a packet in priority order. `accept` ends only the current chain; `drop` (or `reject`) stops evaluation across all chains. Because `inet forge_vps` uses its own table, dropping an unlisted port stops it even if Docker accepts it, while allowing a listed port still lets Docker apply its own isolation rules. Do not edit Docker's own tables (`ip filter`, `ip6 filter`, or experimental `ip docker-bridges` / `ip6 docker-bridges`); see [Docker with nftables](https://docs.docker.com/engine/network/firewall-nftables/).
- **Defaults.** `input` allows loopback, established/related traffic, essential ICMP/ICMPv6 (including Neighbor Discovery and path MTU discovery), and `$ssh_port`. `forward` allows established/related traffic, outbound traffic from non-WAN interfaces to `$wan_if`, and the ports listed in `@docker_tcp_ports` / `@docker_udp_ports`. Unlisted inbound traffic hits `policy drop;` (silent drop). Uncomment the optional `reject` lines if you prefer immediate TCP RST / ICMP unreachable refusals.

Note: container-to-container traffic across separate Docker bridges is not matched by `iifname != $wan_if oifname $wan_if accept` and will be dropped unless you add an explicit rule for those bridges. If your server has more than one public interface or a VPN interface, adjust the `$wan_if` rules explicitly.

## How the SSH drop-in works

OpenSSH processes `Include` files in place, and for each keyword (unless noted otherwise) **the first obtained value is used**. Naming the file with a `00-` prefix ensures it is read before later vendor drop-ins such as cloud-init configs. See [sshd_config(5)](https://man.openbsd.org/sshd_config).

Confirm that `/etc/ssh/sshd_config` contains `Include /etc/ssh/sshd_config.d/*.conf` _before_ any conflicting directives; otherwise the drop-in cannot override them.

The drop-in sets:

- `PubkeyAuthentication yes` and `AuthenticationMethods publickey` (keys only)
- `PasswordAuthentication no` and `KbdInteractiveAuthentication no` (`ChallengeResponseAuthentication` is a deprecated alias)
- `PermitEmptyPasswords no`
- `PermitRootLogin prohibit-password` (blocks root password and keyboard-interactive login; change to `no` once a non-root sudo account is verified)
- `MaxAuthTries 3` (OpenSSH default is `6`) and `LoginGraceTime 30` (OpenSSH default is `120`)
- `X11Forwarding no`

## Check without applying

Firewall template:

```text
sudo nft -c -f /etc/nftables.d/forge-vps.nft
```

`nft -c` (`--check`) validates syntax and netlink transactions without modifying the active ruleset. See [nft(8)](https://www.netfilter.org/projects/nftables/manpage.html).

SSH drop-in:

```text
sudo sshd -t
sudo sshd -T | grep -E '^(pubkeyauthentication|authenticationmethods|passwordauthentication|kbdinteractiveauthentication|permitemptypasswords|permitrootlogin|maxauthtries|logingracetime|x11forwarding) '
```

`-t` checks config syntax and key sanity; `-T` prints the effective configuration after `Include` ordering. If you use `Match` blocks, pass `-C user=admin,host=example.invalid,addr=192.0.2.10` to `sshd -T`. See [sshd(8)](https://man.openbsd.org/sshd).

## Apply with automatic rollback

### 1. Apply nftables

Keep your current SSH session open. Schedule a transient rollback timer that deletes only `inet forge_vps` after 120 seconds, then load the template:

```text
sudo systemd-run --on-active=120s --unit=forge-nft-rollback /usr/sbin/nft delete table inet forge_vps
sudo nft -f /etc/nftables.d/forge-vps.nft
```

From a **second terminal**, open a brand-new SSH connection to the server. Only after it succeeds, cancel the rollback timer:

```text
sudo systemctl stop forge-nft-rollback.timer
```

If you get locked out, wait 120 seconds and the timer deletes `inet forge_vps` without touching Docker's tables. See [systemd-run(1)](https://www.freedesktop.org/software/systemd/man/latest/systemd-run.html).

To persist across reboots without flushing Docker's tables, add `include "/etc/nftables.d/forge-vps.nft"` to `/etc/nftables.conf`, remove any `flush ruleset` line if Docker runs on the host, and enable `nftables.service`.

### 2. Apply SSH drop-in

Before reloading `sshd`, verify you already have working key-based login and **keep your current SSH session open**. Schedule a rollback timer, validate, and reload:

```text
sudo systemd-run --on-active=120s --unit=forge-sshd-rollback /bin/sh -c 'rm -f /etc/ssh/sshd_config.d/00-forge-hardening.conf && systemctl reload ssh'
sudo sshd -t
sudo systemctl reload ssh
```

On Fedora/RHEL/Arch, the service name is `sshd` instead of `ssh` (update both commands).

Keep a second SSH session open while testing: open a **new** SSH login in another terminal and verify password login is refused while key login succeeds, then cancel the timer:

```text
sudo systemctl stop forge-sshd-rollback.timer
```

## Confirm from another machine that a published Docker port is refused

Test from a **separate** host, never from `localhost` (loopback bypasses `$wan_if`).

1. On the server, start a temporary container publishing a port that is **not** in `@docker_tcp_ports` (for example `9090`):

   ```text
   docker run --rm -p 9090:8080 <your-test-http-image>
   ```

2. From another machine, probe both IPv4 and IPv6:

   ```text
   nc -vz -w 3 192.0.2.10 9090
   nc -vz -w 3 2001:db8::10 9090
   ```

   - With the default `policy drop;`, both probes should time out.
   - If you enabled the optional `reject` rules, both probes should immediately return connection refused.

3. Confirm an allowed published port (for example `443`) still connects, and confirm Docker's own tables are still present:

   ```text
   sudo nft list tables
   ```

4. Stop the temporary test container.

## Undo

Remove the firewall table (Docker's tables stay intact):

```text
sudo nft delete table inet forge_vps
sudo rm -f /etc/nftables.d/forge-vps.nft
```

If you added `include "/etc/nftables.d/forge-vps.nft"` to `/etc/nftables.conf`, remove that line too.

Remove the SSH drop-in:

```text
sudo rm -f /etc/ssh/sshd_config.d/00-forge-hardening.conf
sudo sshd -t
sudo systemctl reload ssh
```

## Intentionally left out

These practices are omitted on purpose:

- **Passwordless `sudo` for everything.** Unscoped `NOPASSWD: ALL` lets any compromised agent or script become `root` without review. Grant narrow command rules or require re-authentication.
- **Unencrypted disks as the safety boundary.** Full-disk encryption protects powered-off media at rest, not a running host accessed over SSH or through a compromised process.
- **Interim Ubuntu kernels on LTS.** Stick to the LTS distro's supported series rather than pulling short-lived interim releases onto long-running servers.
- **30-second hardware watchdogs.** Aggressive reboot watchdogs turn brief load spikes or maintenance pauses into abrupt data loss and boot loops.
- **Shared SSH host keys.** Each server must generate its own host keys so compromise or cloning of one host never lets it impersonate another.
- **Unverified pipe-to-shell installs.** Never run `curl <url> | sh` without pinning a release and verifying its checksum or signature first.

## Verification status

These files are documentation templates only. They were not applied to any host, and neither `nft -c -f` nor `sshd -t` was executed here. Run both checks on your target Linux host before applying.
