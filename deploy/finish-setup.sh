#!/bin/sh
set -eu
dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)

docker compose -f "$dir/compose.yaml" exec -T superagent sh -eu -c '
/usr/local/bin/configure-superagent.py --check-inputs

if ! gh-agent auth status --hostname github.com > /dev/null 2>&1; then
    echo "At github.com/login/device, authorize GitHub CLI as $TRIAL_GITHUB_BOT"
    GH_BROWSER=/bin/true gh-agent auth login --hostname github.com --git-protocol https --web
fi

login=$(gh-agent api user --jq .login)
if [ "$login" != "$TRIAL_GITHUB_BOT" ]; then
    echo "Expected $TRIAL_GITHUB_BOT; authenticated as $login." >&2
    exit 1
fi
dir=/home/node/repos/${TRIAL_GITHUB_REPOSITORY#*/}
if [ ! -d "$dir" ]; then
    mkdir -p /home/node/repos
    git -c credential.helper= -c "credential.helper=!/usr/local/bin/gh-agent auth git-credential" \
        clone --no-tags "https://github.com/$TRIAL_GITHUB_REPOSITORY.git" "$dir"
fi
/usr/local/bin/configure-superagent.py
exec /opt/superagent/scripts/dsh-superagent status
'
