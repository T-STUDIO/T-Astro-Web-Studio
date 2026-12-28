#!/usr/bin/env bash
set -euo pipefail

# T-Astro Web Studio - macOS セットアップスクリプト (アプリ本体)
# ダブルクリック、またはターミナルから実行できます。

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

REQUIRED_NODE_MAJOR=20
LAUNCHER_PATH="$SCRIPT_DIR/start-taws.command"

# Apple Silicon / Intel Mac の Homebrew パスを反映
if [ -x /opt/homebrew/bin/brew ]; then
  eval "$(/opt/homebrew/bin/brew shellenv)"
elif [ -x /usr/local/bin/brew ]; then
  eval "$(/usr/local/bin/brew shellenv)"
fi

echo "========================================"
echo " T-Astro Web Studio macOS セットアップ"
echo " 作業フォルダ: $SCRIPT_DIR"
echo "========================================"

if [ ! -f "$SCRIPT_DIR/package.json" ]; then
  echo "[エラー] package.json が見つかりません。"
  echo "このスクリプトは T-Astro Web Studio のフォルダ直下に置いて実行してください。"
  exit 1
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

if has_valid_node; then
  echo "[確認] Node.js $(node -v) / npm $(npm -v) が利用可能です。"
else
  echo "[情報] Node.js ${REQUIRED_NODE_MAJOR} 以上が見つからないため、Homebrew で導入します..."
  if ! command -v brew >/dev/null 2>&1; then
    echo "[情報] Homebrew が見つかりません。公式インストーラを実行します（パスワード入力を求められる場合があります）。"
    /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
    if [ -x /opt/homebrew/bin/brew ]; then
      eval "$(/opt/homebrew/bin/brew shellenv)"
    elif [ -x /usr/local/bin/brew ]; then
      eval "$(/usr/local/bin/brew shellenv)"
    fi
  fi

  if ! command -v brew >/dev/null 2>&1; then
    echo "[エラー] Homebrew の導入を確認できませんでした。"
    echo "手動で Node.js ${REQUIRED_NODE_MAJOR} 以上をインストールしてから再実行してください。"
    exit 1
  fi

  if brew list node >/dev/null 2>&1; then
    brew upgrade node || true
  else
    brew install node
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

if [ -x /opt/homebrew/bin/brew ]; then
  eval "$(/opt/homebrew/bin/brew shellenv)"
elif [ -x /usr/local/bin/brew ]; then
  eval "$(/usr/local/bin/brew shellenv)"
fi

PORT="${PORT:-6002}"
export NODE_ENV=production
export PORT

echo "T-Astro Web Studio を起動します..."
echo "ブラウザで http://localhost:${PORT} を開いてください。"
echo "停止する場合は Ctrl+C を押してください。"

(sleep 2 && open "http://localhost:${PORT}" >/dev/null 2>&1 || true) &
exec npm run start
EOF
chmod +x "$LAUNCHER_PATH"

echo ""
echo "========================================"
echo " セットアップが完了しました"
echo " 起動方法: start-taws.command をダブルクリック"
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
