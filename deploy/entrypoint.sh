#!/bin/sh
# Disks are often attached owned by root (Railway does this), and the server must
# not run as root. So: started as root, hand the data directory to the ordinary
# user in RUN_AS and become that user. Started as anyone else, just run.
set -eu
if [ "$(id -u)" = 0 ]; then
  mkdir -p "$DATA_DIR"
  find "$DATA_DIR" ! -user "$RUN_AS" -exec chown -h "$RUN_AS:$RUN_AS" {} +
  exec setpriv --reuid "$RUN_AS" --regid "$RUN_AS" --init-groups --no-new-privs "$0" "$@"
fi
exec "$@"
