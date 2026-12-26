#!/bin/sh
cd "$(dirname "$0")" || exit 1
sh ./install.sh "$@"
result=$?
printf '\nPress Return to close. '
read -r reply
exit "$result"
