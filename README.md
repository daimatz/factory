# factory

Discord と Web UI から開発を依頼し、設計書作成、設計 PR と AI レビュー、人間の設計承認、実装、実装 PR と AI レビュー、条件付き自動マージまでを進めるソフトウェア開発基盤。

チケット管理には GitHub Issues を使う。Discord／Web UI からの依頼は Issue として登録し、既存 Issue の指定や `factory:requested` ラベルからも開始できる。設計 PR と実装 PR を Issue に紐付け、実装のマージ後に完了する。

一つのプロジェクトに一台の専用 VM を用意して Factory をインストールする。setup で関連する GitHub リポジトリを指定すると clone され、同じプロジェクトの複数 repo を読んで作業できる。

VM には必要なパッケージやツールを追加しながら使う。その変更を環境定義と構築スクリプトに残し、新しい VM で開発環境を再構築できるようにする。Issue に紐付く実行状態や未 push の成果物は VM 外のバックアップから引き継ぐ。

現在は機能設計段階。以下のコマンドは予定する利用方法を示す。

```sh
# プロジェクト専用 VM に Factory をインストールした後
factory setup --project example --repo example/web --repo example/api
factory doctor
factory serve
```

起動後は Discord または Web UI から対象 repo と依頼を指定する。初期版では利用者別の権限管理やログイン連携を設けず、人間による設計承認と実装のレビュー・マージ条件を扱う。

- [全体機能設計](docs/functional-design.md)
