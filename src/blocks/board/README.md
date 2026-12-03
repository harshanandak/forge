# Board

The Board block declares the foreground command used by Board protocol clients.
Enable it by adding the following block to `.forge/config.yaml`.

```yaml
blocks:
  board:
    source:
      builtin: forge/board
```

Run `forge board serve --help` for its arguments. The foreground CLI owns the listener.
