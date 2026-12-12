# Multienv example

Copy this directory into a Git checkout with an `origin/main` tracking branch
and commit the example files there. Run the installed multienv CLI from that
checkout. Issue lookup and cleanup use an authenticated `gh` session.

```bash
export MULTIENV_SKILL_DIR=/path/to/installed/.agents/skills/multienv
multienv() { node "$MULTIENV_SKILL_DIR/scripts/cli.mjs" "$@"; }
export EXAMPLE_TEMPLATE_PASSWORD=local-example-template-password
multienv check-config
multienv prepare 7
multienv up 7
multienv test-start 7
multienv test-readiness 7
multienv down 7
```

Replace `7` with an issue from your repository. For issue 7, DEV HTTP listens
on port 40014 and the separate TEST PostgreSQL listens on port 40015. Both bind
to loopback. The example uses local development credentials. The template seed
applies `migrations/001-example-message.sql` before inserting the example row
from `seeds/example-message.sql`.

The same project also contains `.agents/config/multienv-v2.json`. Select it with
`multienv --config .agents/config/multienv-v2.json check-config` and keep that
selection for subsequent commands. Commit `database.env` before running it:
the library reads the expected connection from Git and compares it with the
application model and authenticated PostgreSQL session. The v2 Compose overlays
load that file into the example services; private storage is discovered from
their mounted data volume. No extra resource allowlist is needed.

The v2 adapter exports ordered `lifecycle` steps and one `environmentFiles`
mapping. `migrationDirectories` drives both migration-change detection and
historical tree hashing; common seed inputs occur once. The existing default
configuration remains a runnable v1 example for consumers of that format.
