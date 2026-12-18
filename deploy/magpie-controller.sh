#!/bin/bash
# Fixed operations only. Never source files from the Magpie account's home.
set -euo pipefail
export PATH=/opt/zyapi-magpie/bin:/usr/sbin:/usr/bin:/sbin:/bin
umask 077
unit=zyapi-magpie.service
root=/opt/zyapi-magpie
state=/var/lib/zyapi-magpie
bin=$root/magpie
version=0.1.6651
sha=da8fc1364600723415c6103932a0abb78b5aa623b7eaeb55980e8a6ff193bd72
cd /
[ "$(id -u)" = 0 ] && [ "$(uname -m)" = x86_64 ] || exit 1
exec 9>/run/zyapi-magpie.lock
flock -n 9 || exit 2
as_user() {
  (cd "$state" && runuser -u zyapi-magpie -- env -i PATH="$root/bin:/usr/bin:/bin" HOME="$state" MAGPIE_GATEWAY_PORT=3425 GOMAXPROCS=2 "$bin" "$@")
}
# ensure_runtime prepares what the unit needs before it starts: the loopback web
# API's key, the CLI shim the service user can execute, and account discovery.
ensure_runtime() {
  mkdir -p "$root/bin"
  chmod 755 "$root" "$root/bin"
  if [ -x /usr/bin/claude.orig ] && [ ! -e "$root/bin/claude" ]; then
    ln -s /usr/bin/claude.orig "$root/bin/claude"
  fi
  if [ ! -s "$root/web.env" ] || ! grep -Eq '^MAGPIE_WEB_KEY=[A-Za-z0-9._~-]{16,128}$' "$root/web.env"; then
    key=$(python3 -I -c 'import secrets; print(secrets.token_hex(16))')
    printf 'MAGPIE_WEB_KEY=%s\n' "$key" > "$root/web.env"
    chmod 600 "$root/web.env"
  fi
}
ready() {
  for i in {1..40}; do
    if systemctl is-active --quiet "$unit" \
      && curl --noproxy '*' -fsS --max-time 2 http://127.0.0.1:3425/api/hello 2>/dev/null | grep -q '"name":"magpie"' \
      && curl --noproxy '*' -fsS --max-time 2 -o /dev/null http://127.0.0.1:3430/manifest.json 2>/dev/null; then
      return 0
    fi
    sleep .4
  done
  return 1
}
case ${1:-} in
  install|update)
    [ -f /etc/systemd/system/$unit ] && id zyapi-magpie >/dev/null || exit 3
    if [ "$1" = install ]; then
      [ ! -e "$bin" ] && [ -z "$(ss -H -ltn 'sport = :3425')" ] || exit 4
    else
      [ -x "$bin" ] || exit 4
      # Only official Linux CLI assets with a SHA-256 published by GitHub.
      release=$(curl --proto '=https' -fsS --max-time 15 https://api.github.com/repos/yetone/magpie/releases/latest | python3 -I -c 'import json,sys; r=json.load(sys.stdin); a=next(a for a in r["assets"] if a["name"]=="magpie-cli-linux-amd64");print(r["tag_name"].removeprefix("v"),a["digest"].removeprefix("sha256:"))')
      read -r version sha <<< "$release"
      [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $sha =~ ^[a-f0-9]{64}$ ]] || exit 5
      current=$(as_user --version | awk '/^magpie / {print $2}')
      [[ $current =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 5
      dpkg --compare-versions "$version" gt "$current" || { printf 'current\n'; exit 0; }
    fi
    ensure_runtime
    stage=$(mktemp -d "$root/stage.XXXXXXXX")
    curl --proto '=https' --proto-redir '=https' -fLsS --max-time 110 "https://github.com/yetone/magpie/releases/download/v$version/magpie-cli-linux-amd64" -o "$stage/magpie"
    printf '%s  %s\n' "$sha" "$stage/magpie" | sha256sum -c - >/dev/null
    chmod 755 "$stage/magpie"
    if [ "$1" = update ]; then
      cp -p "$bin" "$stage/previous"
      systemctl stop "$unit"
      tar -C /var/lib -czf "$stage/state-before.tgz" zyapi-magpie || { systemctl start "$unit"; exit 6; }
    fi
    mv "$stage/magpie" "$bin"
    if ! as_user update auto off >/dev/null || ! as_user accounts discovery on >/dev/null || ! systemctl enable --now "$unit" || ! ready; then
      systemctl stop "$unit"
      mv "$bin" "$stage/failed"
      if [ -f "$stage/previous" ]; then cp -p "$stage/previous" "$bin"; systemctl start "$unit"; else systemctl disable "$unit"; fi
      exit 7
    fi
    printf 'installed\n';;
  stop) systemctl disable --now "$unit";;
  start) ensure_runtime; systemctl enable --now "$unit"; ready;;
  restart) ensure_runtime; systemctl restart "$unit"; ready;;
  add|on|off|refresh)
    systemctl is-active --quiet "$unit" || exit 8
    [[ ${2:-} =~ ^[a-z0-9][a-z0-9-]{0,63}$ ]] || exit 9
    if [ "$1" = add ]; then
      case "$2" in anthropic|openai|google|deepseek|xai|meta|moonshot|moonshot-cn|kimi-code|kimi-code-cn|zhipu|zai|minimax|minimax-cn|stepfun|stepfun-cn|xiaomi|longcat|teleai|baidu-qianfan|tencent-cloud|huaweicloud|volcengine|qwen|qwen-cn|qwen-token-plan|bailian-token-plan|alibaba-token-plan|qwencloud-token-plan|qwencloud|mistral|voyage|groq|bedrock|bedrock-mantle|ollama-cloud|nous|openrouter|vercel|gmicloud|nebius|synthetic|aiand|opencode-go|clinepass|commandcode|together|fireworks|fireworks-nexus|siliconflow|nvidia|modelscope|aihubmix|pipellm|302ai|cherryin|yylx|aigocode|typesafe|vercel-jev|bailian-decision|qwen-decision|volcengine-decision|perplexity-decision) ;; *) exit 9;; esac
      as_user provider add "$2" - >/dev/null
    else
      as_user provider "$1" "$2" >/dev/null
    fi;;
  *) exit 10;;
esac
