#!/usr/bin/env bash
set -euo pipefail

# T-Astro Web Studio - Linux セットアップスクリプト (アプリ本体)
# 対応: Debian / Ubuntu / Raspberry Pi OS (apt-get),
#       Red Hat / Fedora / CentOS / AlmaLinux / Rocky Linux (dnf / yum),
#       Arch Linux (pacman), openSUSE (zypper)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

REQUIRED_NODE_MAJOR=20
NODE_INSTALL_MAJOR=22
LAUNCHER_PATH="$SCRIPT_DIR/start-taws.sh"

echo "========================================"
echo " T-Astro Web Studio Linux セットアップ"
echo " 作業フォルダ: $SCRIPT_DIR"
echo "========================================"

if [ ! -f "$SCRIPT_DIR/package.json" ]; then
  echo "[エラー] package.json が見つかりません。"
  echo "このスクリプトは T-Astro Web Studio のフォルダ直下に置いて実行してください。"
  exit 1
fi

if [ "$(id -u)" -eq 0 ]; then
  SUDO=""
else
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  else
    echo "[エラー] sudo コマンドが見つかりません。root ユーザーで実行するか sudo を導入してください。"
    exit 1
  fi
fi

has_valid_node() {
  if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
    return 1
  fi
  local major
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [ "$major" -ge "$REQUIRED_NODE_MAJOR" ] 2>/dev/null; then
    return 0
  fi
  return 1
}

install_node_debian() {
  echo "[情報] Debian / Ubuntu / Raspberry Pi 系として Node.js ${NODE_INSTALL_MAJOR}.x を導入します..."
  $SUDO apt-get update
  $SUDO apt-get install -y ca-certificates curl gnupg
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_INSTALL_MAJOR}.x" | $SUDO -E bash -
  $SUDO apt-get install -y nodejs
}

install_node_redhat() {
  local pkg_mgr="dnf"
  if ! command -v dnf >/dev/null 2>&1; then
    pkg_mgr="yum"
  fi
  echo "[情報] Red Hat / Fedora 系 (${pkg_mgr}) として Node.js を導入します..."
  local os_id=""
  if [ -r /etc/os-release ]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    os_id="${ID:-}"
  fi
  if [ "$os_id" = "fedora" ]; then
    $SUDO "$pkg_mgr" install -y nodejs npm
    if has_valid_node; then
      return 0
    fi
  fi
  $SUDO "$pkg_mgr" install -y curl
  curl -fsSL "https://rpm.nodesource.com/setup_${NODE_INSTALL_MAJOR}.x" | $SUDO bash -
  $SUDO "$pkg_mgr" install -y nodejs
}

install_node_arch() {
  echo "[情報] Arch 系として Node.js / npm を導入します..."
  $SUDO pacman -Sy --noconfirm nodejs npm
}

install_node_suse() {
  echo "[情報] openSUSE 系として Node.js / npm を導入します..."
  $SUDO zypper --non-interactive install "nodejs${NODE_INSTALL_MAJOR}" "npm${NODE_INSTALL_MAJOR}" \
    || $SUDO zypper --non-interactive install nodejs npm
}

if has_valid_node; then
  echo "[確認] Node.js $(node -v) / npm $(npm -v) が利用可能です。"
else
  echo "[情報] Node.js ${REQUIRED_NODE_MAJOR} 以上が見つからないため、インストールします..."
  if command -v apt-get >/dev/null 2>&1; then
    install_node_debian
  elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then
    install_node_redhat
  elif command -v pacman >/dev/null 2>&1; then
    install_node_arch
  elif command -v zypper >/dev/null 2>&1; then
    install_node_suse
  else
    echo "[エラー] 対応していない Linux パッケージマネージャです。"
    echo "手動で Node.js ${REQUIRED_NODE_MAJOR} 以上と npm をインストールしてから再実行してください。"
    exit 1
  fi

  if ! has_valid_node; then
    echo "[エラー] Node.js ${REQUIRED_NODE_MAJOR} 以上の導入に失敗しました。"
    echo "現在のバージョン: $(node -v 2>/dev/null || echo '未導入')"
    exit 1
  fi
  echo "[完了] Node.js $(node -v) / npm $(npm -v) を導入しました。"
fi

echo ""
echo "[1/3] npm 依存パッケージをインストールしています..."
npm install

echo ""
echo "[2/3] アプリ本体をビルドしています..."
npm run build

echo ""
echo "[3/3] 起動スクリプトを作成しています..."
cat > "$LAUNCHER_PATH" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_DIR"

PORT="${PORT:-6002}"
export NODE_ENV=production
export PORT

echo "T-Astro Web Studio を起動します..."
echo "ブラウザで http://localhost:${PORT} を開いてください。"
echo "停止する場合は Ctrl+C を押してください。"

exec npm run start
EOF
chmod +x "$LAUNCHER_PATH"

echo ""
echo "========================================"
echo " セットアップが完了しました"
echo " 起動方法: ./start-taws.sh"
echo " 接続先URL: http://localhost:6002"
echo "========================================"

if [ -t 0 ]; then
  read -r -p "今すぐ T-Astro Web Studio を起動しますか？ [y/N]: " ans
  case "${ans:-N}" in
    [yY]|[yY][eE][sS])
      exec "$LAUNCHER_PATH"
      ;;
  esac
fi
