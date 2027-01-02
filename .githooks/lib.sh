#!/bin/sh
# Shared helpers for the git hooks and scripts/verify. Source it; do not run it.

find_bun() {
    if [ -n "${BUN_BIN:-}" ] && [ -x "$BUN_BIN" ]; then
        echo "$BUN_BIN"
        return 0
    fi

    # First the one that a shell finds, so that the hooks use the version people see. The fixed places are for a Git GUI
    # that strips the environment.
    for candidate in \
        "$(command -v bun 2> /dev/null || true)" \
        /usr/local/bin/bun \
        /opt/homebrew/bin/bun \
        "${HOME:-}/.bun/bin/bun"; do
        if [ -x "$candidate" ]; then
            echo "$candidate"
            return 0
        fi
    done

    return 1
}
