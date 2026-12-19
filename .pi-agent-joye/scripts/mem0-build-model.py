#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""构建 mem0 embedding 的本地 int8 量化模型（一次性操作，产物不提交）。

背景（2026-11-11）：
  jina-embeddings-v2-base-zh 的 fp32 ONNX 权重有 641MB。常驻服务把它整份读进内存后，
  RSS 约 795MB；其中 ~640MB 是权重，其余才是 Python/onnxruntime/Qdrant。
  对权重做动态 int8 量化后模型降到 ~154MB，常驻 RSS 约 350MB，热查询 14ms（fp32 28ms）。

质量验证（同库 20 条中英混合记忆 + 20 条中文查询）：
  fp32       top1 19/20、top3 20/20、MRR 0.975
  uint8-pc   top1 18/20、top3 20/20、MRR 0.950
  漏掉的 1 条与正确答案分差仅 0.025，top3 仍包含正确答案；真实 7 条库两边都是 7/7。
  因此召回注入（top 8）的行为不变，代价只是排序噪声略增。

用法：
  <venv>/python mem0-build-model.py [输出目录] [--force]

  输出目录缺省取 MEM0_EMBED_MODEL_PATH；两者都没有时落在
  FASTEMBED_CACHE_PATH/mem0-model-jina-zh-uint8。

前置：
  源模型必须先出现在 fastembed 缓存里（正常跑过一次查询即可）。
  量化需要 onnx 包：<venv>/python -m pip install onnx
  （onnxruntime 已随 mem0/fastembed 安装；onnx 只用于这一次量化，运行时不依赖。）

注意：
  产物目录不在 git 里，换机器或清理 .runtime 后需重新执行本脚本。
  切换模型后必须重算存量向量：python mem0-reembed.py --apply（见 README-memory.md）。
"""
import argparse
import glob
import os
import shutil
import sys
import time
from pathlib import Path

MODEL_NAME = "jinaai/jina-embeddings-v2-base-zh"
HF_DIRNAME = "models--jinaai--jina-embeddings-v2-base-zh"
DEFAULT_OUTPUT_NAME = "mem0-model-jina-zh-uint8"


def cache_dir() -> Path:
    """与 mem0-cli.py 相同的缓存推导：显式 env 优先，否则取 venv 同级的 .runtime。"""
    env = os.environ.get("FASTEMBED_CACHE_PATH")
    if env:
        return Path(env)
    try:
        return Path(sys.executable).resolve().parents[2] / "fastembed-cache"
    except Exception:
        return Path.home() / ".cache" / "fastembed"


def find_snapshot(cache: Path) -> Path:
    """返回包含 onnx/model.onnx 的 snapshot 根目录（tokenizer 与 config 的同级）。"""
    pattern = str(cache / HF_DIRNAME / "snapshots" / "*" / "onnx" / "model.onnx")
    matches = sorted(glob.glob(pattern))
    if not matches:
        raise SystemExit(
            f"未找到源模型: {pattern}\n"
            "先让记忆服务下载/预热一次模型（例如运行 mem0-cli.py search \"用户偏好\"），再重试。"
        )
    return Path(matches[-1]).parent.parent


def copy_layout(src: Path, dst: Path) -> None:
    """复制 tokenizer/config 等附属文件；ONNX 权重单独量化，不复制 fp32 原件。"""
    for root, _dirs, files in os.walk(src):
        rel = os.path.relpath(root, src)
        target = dst if rel == "." else dst / rel
        target.mkdir(parents=True, exist_ok=True)
        for name in files:
            if name.endswith(".onnx"):
                continue
            shutil.copy2(Path(root) / name, target / name)


def main() -> int:
    parser = argparse.ArgumentParser(description="构建 mem0 的 int8 embedding 模型")
    parser.add_argument("output", nargs="?", help="输出目录（缺省见文件头）")
    parser.add_argument("--force", action="store_true", help="已存在时重新构建")
    args = parser.parse_args()

    cache = cache_dir()
    out = Path(args.output or os.environ.get("MEM0_EMBED_MODEL_PATH") or (cache / DEFAULT_OUTPUT_NAME))
    model_file = out / "onnx" / "model.onnx"
    if model_file.is_file() and not args.force:
        print(f"已存在，跳过: {model_file}（--force 可重建）")
        return 0
    if model_file.is_file():
        model_file.unlink()

    src = find_snapshot(cache)
    src_model = src / "onnx" / "model.onnx"
    print(f"源模型: {src_model} ({src_model.stat().st_size / 1048576:.1f}MB)")
    print(f"输出目录: {out}")

    try:
        from onnxruntime.quantization import QuantType, quantize_dynamic
    except ImportError:
        raise SystemExit(
            "缺少 onnx 包；量化需要一次性安装：\n"
            f"  {sys.executable} -m pip install onnx"
        )

    copy_layout(src, out)
    started = time.time()
    # per_channel + QUInt8 是本次对比里质量最接近 fp32 的组合（见文件头）。
    # 注意不要量化 Gather（词嵌入表）：那会额外省 ~134MB，但 top1 会再掉 2 条。
    quantize_dynamic(
        str(src_model),
        str(model_file),
        per_channel=True,
        weight_type=QuantType.QUInt8,
    )
    size_mb = model_file.stat().st_size / 1048576
    print(f"量化完成: {size_mb:.1f}MB，耗时 {time.time() - started:.1f}s")

    # 立刻用 fastembed 真实加载一次，确认目录布局与 tokenizer 配套正确。
    try:
        from fastembed import TextEmbedding

        t = time.time()
        model = TextEmbedding(model_name=MODEL_NAME, specific_model_path=str(out))
        vector = list(model.embed(["模型自检"]))[0]
        print(f"自检通过: dim={len(vector)} load={time.time() - t:.2f}s")
    except Exception as e:
        print(f"自检失败: {type(e).__name__}: {e}", file=sys.stderr)
        return 1

    print("\n下一步：")
    print(f"  1. 在 memory-config.json 的 mem0.extraEnv 配置 MEM0_EMBED_MODEL_PATH={out}")
    print("  2. 停止 Pi / 常驻服务后重算存量向量：python mem0-reembed.py --apply")
    print("  3. 重启 Pi，/memory-status 的 warmRssMb 应降到 ~350MB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
