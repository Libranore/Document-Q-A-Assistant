"""Exercise the packaged application and RocketMQ against a fresh loopback pgvector database."""
import os
import subprocess

import semantic_fixture as db


def main():
    db.port = "27578"
    if not db.jar.is_file():
        raise FileNotFoundError(db.jar)
    with db.database():
        # Only the isolated application under test receives the disposable database.
        subprocess.run(
            ["node", "node_modules/@playwright/test/cli.js", "test", "57-acceptance-workbench",
             "-g", "停派期间", "--workers=1", "--reporter=list", "--output=target/acceptance-57-pg"],
            env={**os.environ, "MANUAL_TEST_JAR": str(db.jar),
                 "ACCEPTANCE_57_PG": "true", "ACCEPTANCE_57_PASSWORD": db.password},
            check=True,
        )


if __name__ == "__main__":
    main()
