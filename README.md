# api-queue-proxy

HTTP APIの前段に置く、単一FIFOキュー付きの素通しプロキシです。

このプロキシに来たすべてのHTTPリクエストを同じキューで扱い、上流サーバーへ同時に転送する数だけを `MAX_CONCURRENCY` で制限します。パス、メソッド、JSON、SSEストリーム、ステータスコード、レスポンス本文は解釈せずに転送します。

## 設定

| 環境変数 | 必須 | デフォルト | 説明 |
| --- | --- | --- | --- |
| `UPSTREAM_BASE_URL` | はい | なし | 転送先の上流HTTP APIサーバー |
| `MAX_CONCURRENCY` | いいえ | `1` | 上流へ同時転送する最大数 |
| `PORT` | いいえ | `3000` | プロキシの待受ポート |
| `HOST` | いいえ | `0.0.0.0` | プロキシの待受ホスト |

`UPSTREAM_BASE_URL` には、クライアントがプロキシへ送るパスの前に付けるベースURLを指定します。

例: クライアントが `http://localhost:3000/api/jobs` に送るなら、上流が `https://api.example.com` の場合は `UPSTREAM_BASE_URL=https://api.example.com` にします。

## Docker

```bash
cp .env.example .env
docker compose up --build
```

`.env` で転送先と並列数を指定します。

```env
UPSTREAM_BASE_URL=https://api.example.com
MAX_CONCURRENCY=2
HOST_BIND=127.0.0.1
HOST_PORT=3000
```

ホスト側で動いているAPIサーバーへ転送する場合:

```env
UPSTREAM_BASE_URL=http://host.docker.internal:8000
MAX_CONCURRENCY=2
HOST_BIND=127.0.0.1
HOST_PORT=3000
```

ベースURLを変更できるSDKやHTTPクライアントから使う場合は、このプロキシに向けます。

```bash
export API_BASE_URL=http://localhost:3000
export API_KEY=your-api-key
```

## ローカル実行

```bash
UPSTREAM_BASE_URL=https://api.example.com MAX_CONCURRENCY=2 npm start
```

## テスト

```bash
npm test
```

## License

MIT
