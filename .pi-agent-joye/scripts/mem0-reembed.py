#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""重算 mem0 存量记忆的 dense 向量（embedding 模型变更后使用）。

什么时候需要：
  换 embedding 模型（含 fp32 → int8 量化）后，库里的旧向量还在旧语义空间里，
  新查询向量的分数不可比，召回会明显变差。本脚本按当前 embedder 重新编码每条记忆的
  原文（payload.data），只改向量，不改文本、不调用 LLM、不做事实抽取，因此不会产生新记忆。

安全边界：
  - 默认 dry-run，只统计条目与当前模型；确认后加 --apply 才写入。
  - --apply 默认先备份整个数据目录到 <data_dir>-backup-<时间戳>-preembed；
    备份失败则中止，避免不可逆写入。
  - 嵌入式 Qdrant 同一时间只允许一个实例。执行时必须先停掉 Pi / mem0 常驻服务；
    若仍被占用，脚本会报错退出，不会强行并发。
  - BM25 稀疏向量由 payload 文本确定，update 会一并重算；文本未变时结果不变。

用法：
  <venv>/python mem0-reembed.py                 # dry-run
  <venv>/python mem0-reembed.py --apply         # 备份并写入
  <venv>/python mem0-reembed.py --apply --no-backup
"""
import argparse
import importlib.util
import os
import shutil
import sys
import time
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent


def load_cli():
    """复用 mem0-cli.py 的配置解析、单实例 Memory 构造与本地模型补丁。"""
    spec = importlib.util.spec_from_file_location("mem0cli", HERE / "mem0-cli.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def open_memory(cli, cfg):
    try:
        return cli.get_memory(cfg)
    except Exception as e:
        text = str(e)
        if "already accessed" in text or "already in use" in text:
            raise SystemExit(
                "数据目录被另一个进程占用（通常是 Pi 的 mem0 常驻服务）。\n"
                "先停止 Pi，确认 python 子进程退出后再运行本脚本。\n"
                f"原始错误: {cli.safe_error(text, 300)}"
            )
        raise


def scroll_all(client, collection: str):
    """分页读取全部 point；只取 payload，不取旧向量。"""
    points = []
    offset = None
    while True:
        batch, offset = client.scroll(
            collection_name=collection,
            limit=256,
            offset=offset,
            with_payload=True,
            with_vectors=False,
        )
        points.extend(batch)
        if offset is None:
            return points


def main() -> int:
    parser = argparse.ArgumentParser(description="重算 mem0 存量记忆向量")
    parser.add_argument("--apply", action="store_true", help="实际写入（缺省 dry-run）")
    parser.add_argument("--no-backup", action="store_true", help="--apply 时跳过备份（不推荐）")
    args = parser.parse_args()

    cli = load_cli()
    cfg = cli.load_cfg()
    model_path = cli.embed_model_path()
    print(f"embedder: {model_path or 'fastembed 默认缓存（fp32）'}")
    if not model_path:
        print("提示: MEM0_EMBED_MODEL_PATH 未设置或目录无效，将使用默认 fp32 模型重算。")
        print("      若本意是切 int8，请先 mem0-build-model.py 并配置该变量。")

    ddir = cli.data_dir(cfg)
    if args.apply and not args.no_backup:
        backup = ddir.parent / f"{ddir.name}-backup-{datetime.now():%Y%m%d-%H%M%S}-preembed"
        if backup.exists():
            raise SystemExit(f"备份目录已存在: {backup}")
        print(f"备份: {ddir} -> {backup}")
        shutil.copytree(ddir, backup)
    elif args.apply:
        print("警告: 已跳过备份（--no-backup）")

    memory = open_memory(cli, cfg)
    vector_store = memory.vector_store
    try:
        points = scroll_all(vector_store.client, vector_store.collection_name)
        with_text = [p for p in points if (p.payload or {}).get("data")]
        print(f"共 {len(points)} 条，其中可重算 {len(with_text)} 条")
        if not args.apply:
            print("dry-run：未写入。确认后加 --apply。")
            return 0

        started = time.time()
        done = 0
        for point in with_text:
            text = point.payload.get("data") or point.payload.get("text_lemmatized")
            vector = memory.embedding_model.embed(text, "update")
            # update(vector, payload) 会同时重建 dense 与 bm25 两个命名向量。
            vector_store.update(point.id, vector, point.payload)
            done += 1
            if done % 50 == 0:
                print(f"  已重算 {done}/{len(with_text)}")
        print(f"完成: {done} 条，耗时 {time.time() - started:.1f}s")
    finally:
        # 本地 Qdrant 的目录锁随 client 关闭释放；不关会挡住随后启动的常驻服务。
        try:
            vector_store.client.close()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
