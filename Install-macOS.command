#!/bin/sh
cd "$(dirname "$0")" || exit 1
sh ./install.sh "$@"
result=$?
if [ "$#" -eq 0 ] && [ -t 0 ]; then
  case "${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}" in
    zh*) printf '\n按回车键关闭。' ;;
    *) printf '\nPress Return to close. ' ;;
  esac
  read -r reply
fi
exit "$result"
