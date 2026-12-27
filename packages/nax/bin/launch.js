#!/bin/sh
':' //; exec bun --config=/dev/null --no-env-file "$0" "$@"

// The installed `nax` command: a shell script on its first two lines, JavaScript as a whole.
//
// Bun reads `bunfig.toml` and `.env` from the directory it starts in, and runs a `preload` named there
// before the program. nax starts in checkouts nobody has trusted yet, so that must not happen before its
// own trust prompt. Only flags can prevent it, and `#!/usr/bin/env -S bun <flags>` does not start at all
// on Alpine. The shell sees line 2 as a no-op followed by `exec`; JavaScript sees a string and a comment.
//
// Kept out of the formatter (biome.json): it would break line 2.
import "../dist/nax.js";
