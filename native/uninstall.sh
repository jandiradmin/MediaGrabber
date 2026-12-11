#!/bin/bash
# Удаляет регистрацию посредника yt-dlp из всех браузеров.
DIR="$(cd "$(dirname "$0")" && pwd)"
AS="$HOME/Library/Application Support"
for b in "Vivaldi" "Google/Chrome" "Chromium" "BraveSoftware/Brave-Browser" "Microsoft Edge" "Arc/User Data"; do
  f="$AS/$b/NativeMessagingHosts/com.mediagrabber.ytdlp.json"
  if [ -f "$f" ]; then rm "$f" && echo "✗ $b"; fi
done
rm -f "$DIR/run-host.sh"
