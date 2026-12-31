#!/bin/sh
# Hare 安装脚本（docs/install.md 第 4 节）。POSIX sh，可以重复执行。
#
#   curl -fsSL https://raw.githubusercontent.com/Tigerdwgth/Hare/main/install.sh | sh -s -- --server <relay 地址> --code <邀请码>
#
# 做的事（每一步都打印出来）：
#   1. 找一个 ≥ 22.18 的 Node；没有就把官方 Node 24 LTS 装到 Hare 自己的目录里（不动系统的 Node 和 PATH）；
#   2. 找一个 ≥ 1.0.0 的 zmx；没有就下载官方 1.0.2（固定版本：升级 zmx 可能结束所有会话）；
#   3. 下载 Hare（GitHub Release 的整包，带全部依赖），解到 <prefix>/versions/，<prefix>/current 指向它；
#   4. 写启动器 <prefix>/bin/hare（固定用第 1 步的 Node），链接到 ~/.local/bin/hare；
#   5. 给了 --server 与 --code 时接着 `hare join`：加入 relay、装托管、状态 hook、MCP 工具、确认连上。
# 所有下载都核对 sha256（Node 与 zmx 的值写在下面）；不用 sudo、不写系统目录、不改 shell 配置文件。
#
# 环境变量：
#   HARE_PREFIX        安装目录（默认 ~/.local/share/hare）
#   HARE_BIN_DIR       hare 命令的链接放在哪（默认 ~/.local/bin）
#   HARE_NODE          指定用哪个 node（必须 ≥ 22.18）
#   HARE_NODE_MIRROR   Node 官方包的镜像（默认 https://nodejs.org/dist；国内可用 https://npmmirror.com/mirrors/node）
#   HARE_ZMX_MIRROR    zmx 官方包的下载目录（默认 GitHub Release 的 v1.0.2 目录）
#   HARE_GITHUB_PROXY  加在 https://github.com/… 前面的代理前缀（国内网络）
#   HARE_BUNDLE_URL    直接指定 Hare 整包的地址（可以是 file:///…，给没有外网的机器手搬）
#   HARE_NPM_REGISTRY  只有 --ref 源码安装用：npm registry 镜像（如 https://registry.npmmirror.com）
#   https_proxy 等标准代理变量照常生效。
#
# 整个脚本包在函数里、最后一行才调用：`curl | sh` 半路断开时只读到半个函数，什么都不会执行。
set -eu

HARE_REPO='Tigerdwgth/Hare'
NODE_VERSION='24.22.3'
NODE_MIN='22.18.0'
ZMX_VERSION='1.0.2'
ZMX_MIN='1.0.0'
NEED_FREE_MB=400

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
warn() { printf '⚠️  %s\n' "$*" >&2; }
die() { printf '❌ %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
用法: install.sh [选项]
  --server <地址> --code <邀请码>   装好后接着加入 relay（其余 hare join 的选项原样传过去：
                                    --machine-id --label --no-service --no-hooks --no-messaging --wait
                                    --ca-file <CA 证书> --insecure-skip-tls-verify）
  --version <v4.3.0>                装指定的 Release（默认最新）
  --ref <分支|tag|提交>             装 GitHub 上某个 ref 的源码（本机 npm ci，需要能连 npm registry）
  --prefix <目录>                   安装目录（默认 ~/.local/share/hare，也可用 HARE_PREFIX）
  --private-node                    不用 PATH 里的 node，总是装一份私有 Node
  --no-zmx                          不装 zmx（只运行 relay 或通过配对访问 Dashboard）
  -h, --help                        显示本说明
EOF
}

# ── 小工具 ──────────────────────────────────────────────────

# version_ge A B：A ≥ B（三段数字）
version_ge() {
  printf '%s\n%s\n' "$1" "$2" | awk -F. '
    NR == 1 { a1 = $1; a2 = $2; a3 = $3 }
    NR == 2 { b1 = $1; b2 = $2; b3 = $3 }
    END {
      if (a1 != b1) exit !(a1 > b1)
      if (a2 != b2) exit !(a2 > b2)
      exit !(a3 >= b3)
    }'
}

# node_version <node>：打印 x.y.z；跑不起来时打印空
node_version() {
  "$1" --version 2>/dev/null | sed -n 's/^v\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p'
}

# zmx_version <zmx>：用一个用完即删的私有 socket 目录问（任何 zmx 命令都会建它的 socket 目录）
zmx_version() {
  _zd=$(mktemp -d "${TMPDIR:-/tmp}/hare-zmx-probe.XXXXXX")
  _zv=$(ZMX_DIR="${_zd}" "$1" version 2>/dev/null | sed -n 's/^zmx[[:space:]][[:space:]]*\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -n 1) || _zv=''
  rm -rf "${_zd}"
  printf '%s' "${_zv}"
}

# in_our_bin <绝对路径>：它就在 <prefix>/bin 里（再链接一次会让链接指向自己）。比的是真实目录：--prefix 可能带尾斜杠或是软链接
in_our_bin() {
  [ "$(cd "$(dirname "$1")" && pwd -P)" = "$(cd "${PREFIX}/bin" && pwd -P)" ]
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 -r "$1" | awk '{print $1}'
  else die '找不到 sha256sum / shasum / openssl，无法核对下载的文件'
  fi
}

# download <url> <输出文件> <给人看的名字>
download() {
  say "下载 $3: $1"
  if command -v curl >/dev/null 2>&1; then
    _progress='-sS'
    [ -t 2 ] && _progress='--progress-bar'
    # 低于 1KB/s 持续 60 秒判失败：慢网络上不至于无限挂住
    curl -fL ${_progress} --retry 3 --connect-timeout 20 --speed-limit 1024 --speed-time 60 -o "$2" "$1" || download_failed "$1" "$3"
  elif command -v wget >/dev/null 2>&1; then
    wget -q --tries=3 --timeout=60 -O "$2" "$1" || download_failed "$1" "$3"
  else
    die '找不到 curl 或 wget'
  fi
}

download_failed() {
  rm -f "${DL_DIR}"/* 2>/dev/null || true
  printf '❌ 下载 %s 失败：%s\n' "$2" "$1" >&2
  cat >&2 <<'EOF'
   网络慢或不通时可以换下载源后重跑（已经装好的部分会跳过）：
     HARE_NODE_MIRROR=https://npmmirror.com/mirrors/node    Node 官方包的镜像
     HARE_GITHUB_PROXY=<代理前缀>                           加在 https://github.com/… 前面（Hare 与 zmx 都从 GitHub 下）
     HARE_BUNDLE_URL=file:///<路径>/hare.tar.gz             在别的机器上下好、拷过来
     https_proxy=http://<代理>                              走 HTTP 代理
EOF
  exit 1
}

# verify <文件> <期望的 sha256> <给人看的名字>
verify() {
  _got=$(sha256_of "$1")
  [ "${_got}" = "$2" ] || { rm -f "$1"; die "$3 的 sha256 不符（期望 $2，实际 ${_got}）：文件损坏或被替换，已删除。换一个下载源重试"; }
  say "  sha256 核对通过"
}

github() {
  printf '%s%s' "${HARE_GITHUB_PROXY:-}" "https://github.com/$1"
}

# ── 平台 ────────────────────────────────────────────────────

detect_platform() {
  case "$(uname -s)" in
    Darwin) NODE_OS=darwin; ZMX_OS=macos ;;
    Linux) NODE_OS=linux; ZMX_OS=linux ;;
    *) die "不支持的系统: $(uname -s)（Hare 支持 macOS 与 Linux）" ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) NODE_ARCH=arm64; ZMX_ARCH=aarch64 ;;
    x86_64|amd64) NODE_ARCH=x64; ZMX_ARCH=x86_64 ;;
    *) die "不支持的架构: $(uname -m)（Hare 支持 arm64 与 x86_64）" ;;
  esac
  say "平台: ${NODE_OS}-${NODE_ARCH}"
}

# 写死的官方校验和：Node 取自 nodejs.org 的 SHASUMS256.txt（与 npmmirror 镜像的那份逐行一致），
# zmx 取自 GitHub Release 每个包的 sha256 digest（与包旁边的 .sha256 文件一致）
node_sha256() {
  case "${NODE_OS}-${NODE_ARCH}" in
    darwin-arm64) echo ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd ;;
    darwin-x64) echo 977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7 ;;
    linux-arm64) echo 261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8 ;;
    linux-x64) echo 061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2 ;;
  esac
}

zmx_sha256() {
  case "${ZMX_OS}-${ZMX_ARCH}" in
    macos-aarch64) echo 340732b4c4251162487e7865af05b29c45b5ebb667647452916f37253c5e6565 ;;
    macos-x86_64) echo 9c892d925f02de960ad29e81a8cd1d0ecab68d81178b7179bf8e8648cac12199 ;;
    linux-aarch64) echo 630c47a1ff93112df5a323e4cee8bfe9abaec0d16501f7f160c33093b914ee7c ;;
    linux-x86_64) echo 2b749b04da1f09a60d08b296b0cb530408f45673bd1e26d6c004b7d96d36f4dd ;;
  esac
}

check_disk() {
  mkdir -p "${PREFIX}"
  _free=$(df -Pk "${PREFIX}" | awk 'NR == 2 {print int($4 / 1024)}')
  [ "${_free}" -ge "${NEED_FREE_MB}" ] || die "${PREFIX} 所在分区只剩 ${_free} MB，安装要 ${NEED_FREE_MB} MB 左右（Node、Hare 与依赖）。清出空间，或用 --prefix 装到别的分区"
}

# ── 1. Node ─────────────────────────────────────────────────

ensure_node() {
  step "Node（需要 ≥ ${NODE_MIN}）"
  _private="${PREFIX}/node/node-v${NODE_VERSION}-${NODE_OS}-${NODE_ARCH}/bin/node"
  NODE=''
  if [ -n "${HARE_NODE:-}" ]; then
    NODE=$(command -v "${HARE_NODE}") || die "HARE_NODE=${HARE_NODE} 找不到"
    case "${NODE}" in /*) ;; *) die "HARE_NODE 要写绝对路径或 PATH 里的命令名: ${HARE_NODE}" ;; esac
    _v=$(node_version "${NODE}")
    [ -n "${_v}" ] && version_ge "${_v}" "${NODE_MIN}" || die "HARE_NODE=${HARE_NODE} 不可用或版本太旧（${_v:-跑不起来}），需要 ≥ ${NODE_MIN}"
    say "用 HARE_NODE 指定的 ${NODE}（v${_v}）"
  elif [ -x "${_private}" ]; then
    NODE=${_private}
    say "已有私有 Node：${NODE}（v$(node_version "${NODE}")），跳过"
  elif [ "${PRIVATE_NODE}" = 0 ] && command -v node >/dev/null 2>&1; then
    _path_node=$(command -v node)
    _v=$(node_version "${_path_node}")
    if [ -n "${_v}" ] && version_ge "${_v}" "${NODE_MIN}"; then
      NODE=${_path_node}
      say "用 PATH 里的 ${NODE}（v${_v}）"
    else
      say "PATH 里的 ${_path_node} 是 v${_v:-?}，低于 ${NODE_MIN}：装一份私有的 Node ${NODE_VERSION}（不动它）"
    fi
  fi
  if [ -z "${NODE}" ]; then
    _name="node-v${NODE_VERSION}-${NODE_OS}-${NODE_ARCH}"
    _mirror=${HARE_NODE_MIRROR:-https://nodejs.org/dist}
    download "${_mirror%/}/v${NODE_VERSION}/${_name}.tar.gz" "${DL_DIR}/${_name}.tar.gz" "Node ${NODE_VERSION}"
    verify "${DL_DIR}/${_name}.tar.gz" "$(node_sha256)" "Node ${NODE_VERSION}"
    mkdir -p "${PREFIX}/node"
    rm -rf "${PREFIX}/node/.incoming"
    mkdir "${PREFIX}/node/.incoming"
    tar -xzf "${DL_DIR}/${_name}.tar.gz" -C "${PREFIX}/node/.incoming"
    rm -rf "${PREFIX}/node/${_name}"
    mv "${PREFIX}/node/.incoming/${_name}" "${PREFIX}/node/${_name}"
    rm -rf "${PREFIX}/node/.incoming" "${DL_DIR}/${_name}.tar.gz"
    NODE=${_private}
    say "已装到 ${PREFIX}/node/${_name}"
  fi
  mkdir -p "${PREFIX}/bin"
  if in_our_bin "${NODE}"; then
    say "沿用 ${PREFIX}/bin/node -> $(readlink "${PREFIX}/bin/node")"
    return
  fi
  ln -sfn "${NODE}" "${PREFIX}/bin/node"
  [ -n "$(node_version "${PREFIX}/bin/node")" ] || die "${PREFIX}/bin/node -> ${NODE} 跑不起来（${NODE} 可能又指回了它）。用 HARE_NODE=<node 的真实路径> 重跑"
  say "${PREFIX}/bin/node -> ${NODE}（启动器、托管单元、hook、MCP 都用它）"
}

# ── 2. zmx ──────────────────────────────────────────────────

ensure_zmx() {
  step "zmx（需要 ≥ ${ZMX_MIN}，Hare 实测 ${ZMX_VERSION}）"
  if [ "${NO_ZMX}" = 1 ]; then
    say '按 --no-zmx 跳过（这台机器只运行 relay 或通过配对访问 Dashboard）'
    return
  fi
  _ours="${PREFIX}/bin/zmx"
  if [ -x "${_ours}" ] && [ ! -L "${_ours}" ]; then
    _v=$(zmx_version "${_ours}")
    if [ -n "${_v}" ] && version_ge "${_v}" "${ZMX_MIN}"; then say "已有 ${_ours}（${_v}），跳过"; return; fi
  fi
  if command -v zmx >/dev/null 2>&1; then
    _found=$(command -v zmx)
    _v=$(zmx_version "${_found}")
    if [ -n "${_v}" ] && version_ge "${_v}" "${ZMX_MIN}"; then
      in_our_bin "${_found}" || ln -sfn "${_found}" "${_ours}"
      say "用 PATH 里的 ${_found}（${_v}）"
      [ "${_v}" = "${ZMX_VERSION}" ] || warn "这不是 Hare 实测的 ${ZMX_VERSION}；升级 / 换 zmx 版本前先在 Dashboard 里收尾，换版本可能结束所有会话"
      return
    fi
    say "PATH 里的 ${_found} 版本 ${_v:-读不出}，低于 ${ZMX_MIN}：另装一份 ${ZMX_VERSION} 到 ${_ours}（不动它）"
  fi
  _name="zmx-${ZMX_VERSION}-${ZMX_OS}-${ZMX_ARCH}.tar.gz"
  _base=${HARE_ZMX_MIRROR:-$(github "neurosnap/zmx/releases/download/v${ZMX_VERSION}")}
  download "${_base%/}/${_name}" "${DL_DIR}/${_name}" "zmx ${ZMX_VERSION}"
  verify "${DL_DIR}/${_name}" "$(zmx_sha256)" "zmx ${ZMX_VERSION}"
  rm -f "${_ours}"
  tar -xzf "${DL_DIR}/${_name}" -C "${PREFIX}/bin" zmx
  chmod 755 "${_ours}"
  rm -f "${DL_DIR}/${_name}"
  say "已装到 ${_ours}（$(zmx_version "${_ours}")）"
}

# ── 3. Hare 本体 ─────────────────────────────────────────────

# 解开的包里取版本目录名：<版本>-<提交号前 12 位>
build_dir_name() {
  "${NODE}" -e 'const b = require(process.argv[1]); process.stdout.write(b.commit ? `${b.version}-${b.commit.slice(0, 12)}` : b.version)' "$1/BUILD.json"
}

# 原子地把 current 指到 versions/<名字>（symlink 到临时名再 rename，rename 会替换掉旧链接）
switch_current() {
  "${NODE}" -e '
    const fs = require("fs"), path = require("path");
    const [prefix, name] = process.argv.slice(1);
    const tmp = path.join(prefix, `.current-${process.pid}`);
    fs.symlinkSync(path.join("versions", name), tmp);
    fs.renameSync(tmp, path.join(prefix, "current"));' "${PREFIX}" "$1"
}

fetch_bundle() {
  if [ -n "${HARE_BUNDLE_URL:-}" ]; then _url=${HARE_BUNDLE_URL}
  elif [ -n "${VERSION}" ]; then _url=$(github "${HARE_REPO}/releases/download/${VERSION}/hare.tar.gz")
  else _url=$(github "${HARE_REPO}/releases/latest/download/hare.tar.gz")
  fi
  download "${_url}" "${DL_DIR}/hare.tar.gz" 'Hare'
  download "${_url}.sha256" "${DL_DIR}/hare.tar.gz.sha256" 'Hare 的校验和'
  verify "${DL_DIR}/hare.tar.gz" "$(awk '{print $1; exit}' "${DL_DIR}/hare.tar.gz.sha256")" 'Hare'
  tar -xzf "${DL_DIR}/hare.tar.gz" -C "$1"
  mv "$1/hare" "$1/app"
}

fetch_source() {
  _url=$(github "${HARE_REPO}/archive/${REF}.tar.gz")
  download "${_url}" "${DL_DIR}/source.tar.gz" "Hare 源码（${REF}）"
  say '  源码包没有校验和，只靠 HTTPS'
  # GitHub 的源码包由 git archive 生成，第一个 pax 头里记着提交号
  _commit=$(gzip -dc "${DL_DIR}/source.tar.gz" | dd bs=512 count=2 2>/dev/null | tr '\0' '\n' | sed -n 's/^[0-9]* comment=\([0-9a-f]\{40\}\)$/\1/p' | head -n 1)
  tar -xzf "${DL_DIR}/source.tar.gz" -C "$1"
  for _d in "$1"/*/; do mv "${_d}" "$1/app"; break; done
  _npm_dir=$("${NODE}" -p 'require("path").dirname(require("fs").realpathSync(process.execPath))')
  [ -x "${_npm_dir}/npm" ] || die "${_npm_dir} 里没有 npm（源码安装要用 npm ci；改用 Release 整包安装则不需要）"
  for _d in "$1/app" "$1/app/packages/server"; do
    say "  npm ci --omit=dev（${_d}）"
    # 赋值不能放在展开结果里当命令前缀（sh 会把它当成命令名）：在子 shell 里 export
    (cd "${_d}" && export PATH="${_npm_dir}:${PATH}" && if [ -n "${HARE_NPM_REGISTRY:-}" ]; then export npm_config_registry="${HARE_NPM_REGISTRY}"; fi \
      && npm ci --omit=dev --no-audit --no-fund --loglevel=error </dev/null) \
      || { rm -rf "$1" "${DL_DIR}/source.tar.gz"; die "npm ci 失败（${_d}）。连不上 npm registry 时设 HARE_NPM_REGISTRY=https://registry.npmmirror.com 重跑，或改用 Release 整包（去掉 --ref）"; }
  done
  "${NODE}" -e '
    const fs = require("fs"), path = require("path");
    const [dir, commit, ref] = process.argv.slice(1);
    const { version } = require(path.join(dir, "package.json"));
    fs.writeFileSync(path.join(dir, "BUILD.json"), JSON.stringify({ version, commit: commit || null, source: "ref", ref, builtAt: new Date().toISOString() }, null, 2) + "\n");' "$1/app" "${_commit}" "${REF}"
}

install_hare() {
  step 'Hare'
  if [ -L "${PREFIX}/current" ] && [ -z "${VERSION}${REF}${HARE_BUNDLE_URL:-}" ]; then
    say "已装 $(build_dir_name "${PREFIX}/current")（${PREFIX}/current），跳过；升级用 hare upgrade"
    return
  fi
  mkdir -p "${PREFIX}/versions"
  _in="${PREFIX}/versions/.incoming-$$"
  rm -rf "${_in}"
  mkdir "${_in}"
  if [ -n "${REF}" ]; then fetch_source "${_in}"; else fetch_bundle "${_in}"; fi
  _name=$(build_dir_name "${_in}/app")
  # hare upgrade --force 重装过的那一版在 versions/<名字>-r<时间>，不带后缀的是换下来的旧目录：当前就是这一版时不切回去
  if [ -L "${PREFIX}/current" ] && [ "$(build_dir_name "${PREFIX}/current" 2>/dev/null)" = "${_name}" ]; then
    rm -rf "${_in}" "${DL_DIR}"/hare.tar.gz* "${DL_DIR}/source.tar.gz"
    say "当前就是 ${_name}（${PREFIX}/current -> $(readlink "${PREFIX}/current")），不用换；要重装用 hare upgrade --force"
    return
  fi
  if [ -d "${PREFIX}/versions/${_name}" ]; then
    say "版本 ${_name} 已经在 ${PREFIX}/versions/ 里，用现成的"
  else
    mv "${_in}/app" "${PREFIX}/versions/${_name}"
  fi
  rm -rf "${_in}" "${DL_DIR}"/hare.tar.gz* "${DL_DIR}/source.tar.gz"
  switch_current "${_name}"
  say "${PREFIX}/current -> versions/${_name}"
}

# ── 4. 启动器 ────────────────────────────────────────────────

write_launcher() {
  step 'hare 命令'
  case "${PREFIX}" in *"'"*) die "安装目录不能含单引号: ${PREFIX}" ;; esac
  cat > "${PREFIX}/bin/hare.tmp" <<EOF
#!/bin/sh
# 由 Hare 的安装脚本生成（docs/install.md 第 3 节）；重跑安装脚本会重写。
# 固定用 \${HARE_PREFIX}/bin/node，PATH 最前面放 \${HARE_PREFIX}/bin（zmx 在这里），代码在 \${HARE_PREFIX}/current。
HARE_PREFIX='${PREFIX}'
HARE_APP_DIR="\${HARE_PREFIX}/current"
export HARE_PREFIX HARE_APP_DIR
case ":\${PATH}:" in
  *":\${HARE_PREFIX}/bin:"*) ;;
  *) PATH="\${HARE_PREFIX}/bin:\${PATH}"; export PATH ;;
esac
exec "\${HARE_PREFIX}/bin/node" "\${HARE_APP_DIR}/bin/cli.js" "\$@"
EOF
  chmod 755 "${PREFIX}/bin/hare.tmp"
  mv -f "${PREFIX}/bin/hare.tmp" "${PREFIX}/bin/hare"
  say "启动器: ${PREFIX}/bin/hare"
  mkdir -p "${BIN_DIR}"
  _link="${BIN_DIR}/hare"
  if [ -L "${_link}" ] && [ "$(readlink "${_link}")" = "${PREFIX}/bin/hare" ]; then
    say "${_link} 已指向它"
  elif [ -e "${_link}" ] || [ -L "${_link}" ]; then
    warn "${_link} 已经存在、不是这次装的（可能是 npm link 的旧版本），没有覆盖。用绝对路径 ${PREFIX}/bin/hare，或删掉它后重跑"
    HARE_CMD="${PREFIX}/bin/hare"
    return
  else
    ln -s "${PREFIX}/bin/hare" "${_link}"
    say "${_link} -> ${PREFIX}/bin/hare"
  fi
  HARE_CMD=hare
  case ":${PATH}:" in
    *":${BIN_DIR}:"*) ;;
    *) HARE_CMD="${_link}"
       say "注意：${BIN_DIR} 不在 PATH 里。把下面这行加进你的 shell 配置（脚本不替你改）："
       say "  export PATH=\"${BIN_DIR}:\${PATH}\"" ;;
  esac
}

# ── 主流程 ───────────────────────────────────────────────────

main() {
  SERVER=''; CODE=''; VERSION=''; REF=''; PRIVATE_NODE=0; NO_ZMX=0; JOIN_ARGS=''
  PREFIX=${HARE_PREFIX:-${HOME}/.local/share/hare}
  BIN_DIR=${HARE_BIN_DIR:-${HOME}/.local/bin}
  while [ $# -gt 0 ]; do
    case "$1" in
      --server) SERVER=${2:?--server 后面要跟 relay 地址}; shift 2 ;;
      --code) CODE=${2:?--code 后面要跟邀请码}; shift 2 ;;
      --version) VERSION=${2:?--version 后面要跟版本，如 v4.3.0}; shift 2 ;;
      --ref) REF=${2:?--ref 后面要跟分支 / tag / 提交}; shift 2 ;;
      --prefix) PREFIX=${2:?--prefix 后面要跟目录}; shift 2 ;;
      --private-node) PRIVATE_NODE=1; shift ;;
      --no-zmx) NO_ZMX=1; shift ;;
      --machine-id|--label|--wait|--ca-file)
        case "${2:?$1 后面要跟值}" in *[[:space:]]*) die "$1 的值不能含空白（要带空格的备注，装好后单独跑 hare join）" ;; esac
        JOIN_ARGS="${JOIN_ARGS} $1 $2"; shift 2 ;;
      --no-service|--no-hooks|--no-messaging|--insecure-skip-tls-verify) JOIN_ARGS="${JOIN_ARGS} $1"; shift ;;
      -h|--help) usage; return 0 ;;
      *) usage >&2; die "不认识的参数: $1" ;;
    esac
  done
  [ -z "${SERVER}" ] && [ -n "${CODE}" ] && die '给了 --code 就要给 --server'
  [ -n "${SERVER}" ] && [ -z "${CODE}" ] && die '给了 --server 就要给 --code（邀请码由管理员签发：hare invite，或 Dashboard 的「设置 → 管理 → 管理开发机」）'
  [ -n "${VERSION}" ] && [ -n "${REF}" ] && die '--version 与 --ref 只能二选一'
  case "${PREFIX}" in /*) ;; *) die "安装目录要写绝对路径: ${PREFIX}" ;; esac

  say 'Hare 安装脚本'
  detect_platform
  check_disk
  DL_DIR="${PREFIX}/downloads"
  mkdir -p "${DL_DIR}"
  ensure_node
  ensure_zmx
  install_hare
  write_launcher

  rmdir "${DL_DIR}" 2>/dev/null || true

  if [ -n "${SERVER}" ]; then
    step '加入 relay（hare join）'
    say "执行: ${HARE_CMD} join --server ${SERVER} --code ****${JOIN_ARGS}"
    # 邀请码只作为参数交给 hare join，不写进任何文件；JOIN_ARGS 是上面逐个认过的选项，按空格拆开是有意的
    # shellcheck disable=SC2086
    "${PREFIX}/bin/hare" join --server "${SERVER}" --code "${CODE}" ${JOIN_ARGS} </dev/null
  else
    step '装好了'
    say "配对访问：旧机执行 hare pair host，新机执行 ${HARE_CMD} pair connect，输入同一 Key"
    say "开发机：${HARE_CMD} join --server <relay 地址> --code <邀请码>   # 加入 relay、装托管 / 状态 hook / MCP，并确认连上"
    say "relay：${HARE_CMD} server init --admin <管理员用户名>           # 数据目录、管理员、托管，打印访问地址"
    say "自检：${HARE_CMD} doctor"
  fi
}

main "$@"
