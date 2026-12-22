#!/usr/bin/env bash

set -e

# Without a UTF-8 locale, tmux renders multibyte glyphs as `_`.
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8

DEMO_DIR="$(cd "$(dirname "$0")" && pwd)"
CONF="$DEMO_DIR/tmux-clean.conf"

CDKD_BIN="$(cd "$DEMO_DIR/../.." && pwd)/dist/cli.js"
SHADOW_BIN="$(mktemp -d)"
ln -sf "$CDKD_BIN" "$SHADOW_BIN/cdkd"
export PATH="$SHADOW_BIN:$PATH"
trap 'rm -rf "$SHADOW_BIN"' EXIT

# Record with a pinned older CDK_BIN: newer `cdk deploy` prints the change-set ARN, which exposes
# the AWS account id.
CDK_BIN="${CDK_BIN:-cdk}"

(cd "$DEMO_DIR" && $CDK_BIN synth --all >/dev/null 2>&1)

# tmux's pseudo-TTY is detected as non-color, so FORCE_COLOR=1 is needed for cdkd's colors.
ENV='FORCE_COLOR=1 COLORTERM=truecolor'

LEFT_CMD="echo '\$ time cdkd deploy CdkdDemoCdkd -a cdk.out'; echo; $ENV time cdkd deploy CdkdDemoCdkd -a cdk.out"
RIGHT_CMD="echo '\$ time cdk deploy CdkdDemoCdk -a cdk.out'; echo; $ENV time $CDK_BIN deploy CdkdDemoCdk -a cdk.out"

tmux -f "$CONF" new-session  -d -s demo -x 220 -y 40 "bash -c \"$LEFT_CMD; sleep 9999\""
tmux select-pane -t demo:0.0 -T '#[fg=#a6e3a1,bold]  cdkd ─  cdkd deploy '
tmux split-window -h -t demo:0.0 "bash -c \"$RIGHT_CMD; sleep 9999\""
tmux select-pane -t demo:0.1 -T '#[fg=#f38ba8,bold]  CFn  ─  cdk deploy '
tmux attach -t demo
