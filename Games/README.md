# Games

Drop standalone Windows game folders here, then run **Scan games folder** in the
interactive Library (or `openlauncher games scan`). OpenLauncher only stores paths
to the `.exe` files — nothing is copied or moved.

```
Games/
└── Celeste/
    └── Celeste.exe
```

This folder is the built-in default lookup location. You can point scanning at a
different folder at any time with:

```sh
openlauncher settings games-dir /path/to/your/games
```

or from **Settings → Change games folder** in the interactive interface. Resetting
the lookup folder switches back to this `Games/` directory.

Game binaries in this folder are ignored by git; this README is tracked.
